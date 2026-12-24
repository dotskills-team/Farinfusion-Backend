import { Types } from "mongoose";
import { Order } from "./order.model";
import { OrderStatus } from "./order.interface";
import { Courier } from "../courier/courier.model";

/** Date range as the dashboard receives it. */
export interface DateRange {
  $gte?: Date;
  $lte?: Date;
}

/** The dates to save when an order moves to this status. */
export const statusDates = (status?: string) => {
  const now = new Date();

  switch (status) {
    case OrderStatus.COMPLETED:
      return { deliveredAt: now };
    case OrderStatus.PARTIAL:
      return { partialDeliveredAt: now };
    case OrderStatus.CANCELLED:
      return { cancelledAt: now };
    default:
      return {};
  }
};

export const DONE_STATUSES = [OrderStatus.COMPLETED, OrderStatus.PARTIAL];

export const isStatus = (...statuses: OrderStatus[]) => ({
  $in: ["$orderStatus", statuses],
});

// The day each thing happened. Some older orders have no such date, so those
// fall back to their last update.
//
// Until 24 December 2026 the courier sync kept moving confirmedAt to its latest
// run. An order is confirmed before its parcel is booked, so the earlier of the
// two dates is the real one.
export const confirmedDate = {
  $ifNull: [
    {
      $cond: [
        { $gt: ["$confirmedAt", null] },
        { $min: ["$confirmedAt", "$courierAssignedAt"] },
        null,
      ],
    },
    {
      $cond: [
        isStatus(OrderStatus.CONFIRMED, ...DONE_STATUSES),
        "$updatedAt",
        null,
      ],
    },
  ],
};

/** Real delivery date of a partly delivered order whose saved date is late. */
export interface PartialDate {
  order: Types.ObjectId;
  date: Date;
}

// The courier sync runs every five minutes, so a longer gap is not sync delay.
const SYNC_DELAY = 15 * 60 * 1000;

const loadPartialDates = async (): Promise<PartialDate[]> => {
  const orders = await Order.aggregate([
    {
      $match: {
        orderStatus: OrderStatus.PARTIAL,
        partialDeliveredAt: { $ne: null },
      },
    },
    {
      $lookup: {
        from: Courier.collection.name,
        localField: "_id",
        foreignField: "order",
        as: "couriers",
      },
    },
    { $project: { partialDeliveredAt: 1, "couriers.rawResponse.data": 1 } },
  ]);

  return orders.flatMap(({ _id, partialDeliveredAt, couriers }) => {
    // Pathao sends "2026-12-21 16:13:20", Bangladesh time.
    const dates = couriers
      .map((courier: any) => courier.rawResponse?.data)
      .filter((data: any) => data?.order_status_slug === "Partial_Delivery")
      .map((data: any) =>
        Date.parse(`${String(data.updated_at).replace(" ", "T")}+06:00`),
      )
      .filter((time: number) => !Number.isNaN(time));

    const time = Math.min(...dates);

    return time < partialDeliveredAt.getTime() - SYNC_DELAY
      ? [{ order: _id, date: new Date(time) }]
      : [];
  });
};

const PARTIAL_DATES_TTL = 5 * 60 * 1000;
let partialDatesCache: { at: number; dates: Promise<PartialDate[]> } | undefined;

/**
 * Partly delivered orders saved with a later date than the courier reports. On
 * 24 December 2026 one sync run dated some 100 old parcels that same day. The
 * saved orders are left alone; the figures use these dates instead. They hardly
 * ever change, so they are kept for a few minutes. All time needs none.
 */
export const getPartialDates = async (
  range?: DateRange,
): Promise<PartialDate[]> => {
  if (!range) return [];

  const now = Date.now();
  if (!partialDatesCache || now - partialDatesCache.at > PARTIAL_DATES_TTL) {
    const entry = { at: now, dates: loadPartialDates() };
    partialDatesCache = entry;
    // A failed load must not be kept.
    entry.dates.catch(() => {
      if (partialDatesCache === entry) partialDatesCache = undefined;
    });
  }

  return partialDatesCache.dates;
};

/** The day an order was partly delivered. */
export const partialDate = (partialDates: PartialDate[]) =>
  partialDates.length
    ? {
        $switch: {
          branches: partialDates.map(({ order, date }) => ({
            case: { $eq: ["$_id", order] },
            then: date,
          })),
          default: "$partialDeliveredAt",
        },
      }
    : "$partialDeliveredAt";

/** The day an order was delivered, fully or partly. */
export const doneDate = (partialDates: PartialDate[]) => ({
  $ifNull: [
    {
      $cond: [
        isStatus(OrderStatus.PARTIAL),
        partialDate(partialDates),
        "$deliveredAt",
      ],
    },
    "$updatedAt",
  ],
});

export const cancelledDate = { $ifNull: ["$cancelledAt", "$updatedAt"] };

/** Expression: the date is set and lies inside the range (any date if none). */
export const inRange = (date: any, range?: DateRange) => ({
  $and: [
    { $gt: [date, null] },
    ...(range?.$gte ? [{ $gte: [date, range.$gte] }] : []),
    ...(range?.$lte ? [{ $lte: [date, range.$lte] }] : []),
  ],
});

/** Conditions for orders with any date of interest inside the range. */
export const anyDateIn = (range: DateRange, partialDates: PartialDate[]) => [
  ...[
    "createdAt",
    "confirmedAt",
    "courierAssignedAt",
    "deliveredAt",
    "partialDeliveredAt",
    "cancelledAt",
    "updatedAt",
  ].map((field) => ({ [field]: range })),
  { _id: { $in: partialDates.map(({ order }) => order) } },
];

/** Match for orders delivered, fully or partly, inside the range. */
export const deliveredMatch = (
  range: DateRange | undefined,
  partialDates: PartialDate[],
) => ({
  orderStatus: { $in: DONE_STATUSES },
  $expr: inRange(doneDate(partialDates), range),
});

/** Product income: shipping is not income, and an advance is already paid. */
export const orderRevenue = {
  $add: [
    { $subtract: ["$total", { $ifNull: ["$shippingCost", 0] }] },
    { $ifNull: ["$advanceDetails.amount", 0] },
  ],
};

/** Commission is a fixed amount per delivered order; no rate means none. */
export const sellerCommission = {
  $max: [{ $ifNull: ["$seller.commissionSalary", 0] }, 0],
};

const countIf = (...conditions: any[]) => ({
  $sum: { $cond: [{ $and: conditions }, 1, 0] },
});

/**
 * Sales figures per seller. Every figure counts by its own date: new orders by
 * creation, confirmed by confirmation, delivered (with revenue and commission)
 * by delivery, cancelled by cancellation. Orders without a seller come back as
 * one row with a null _id.
 */
export const getSalesPerformance = async ({
  range,
  partialDates,
  sellerId,
  filter = {},
}: {
  range?: DateRange;
  partialDates: PartialDate[];
  sellerId?: string;
  filter?: Record<string, unknown>;
}) => {
  const created = inRange("$createdAt", range);
  const done = inRange(doneDate(partialDates), range);

  return Order.aggregate([
    {
      $match: {
        isDeleted: false,
        isPublished: true,
        ...filter,
        ...(sellerId && { seller: new Types.ObjectId(sellerId) }),
        ...(range && {
          $or: anyDateIn(range, partialDates),
        }),
      },
    },
    {
      $group: {
        _id: { $ifNull: ["$seller", null] },
        totalOrders: countIf(created),
        pendingOrders: countIf(created, isStatus(OrderStatus.PENDING)),
        waitingOrders: countIf(
          created,
          isStatus(OrderStatus.WAITING_FOR_STOCK),
        ),
        confirmedOrders: countIf(inRange(confirmedDate, range)),
        completedOrders: countIf(done, isStatus(OrderStatus.COMPLETED)),
        partialOrders: countIf(done, isStatus(OrderStatus.PARTIAL)),
        cancelledOrders: countIf(
          inRange(cancelledDate, range),
          isStatus(OrderStatus.CANCELLED),
        ),
        revenue: {
          $sum: {
            $cond: [
              { $and: [done, isStatus(...DONE_STATUSES)] },
              orderRevenue,
              0,
            ],
          },
        },
      },
    },
    {
      $match: {
        $or: [
          "totalOrders",
          "confirmedOrders",
          "completedOrders",
          "partialOrders",
          "cancelledOrders",
        ].map((field) => ({ [field]: { $gt: 0 } })),
      },
    },
    {
      $lookup: {
        from: "users",
        localField: "_id",
        foreignField: "_id",
        as: "seller",
      },
    },
    { $unwind: { path: "$seller", preserveNullAndEmptyArrays: true } },
    {
      $addFields: {
        sellerName: { $ifNull: ["$seller.name", "Unassigned"] },
        email: "$seller.email",
        phone: "$seller.phone",
        role: "$seller.role",
        profileImage: "$seller.profileImage",
        commissionPerOrder: sellerCommission,
        totalCommission: {
          $multiply: [
            sellerCommission,
            { $add: ["$completedOrders", "$partialOrders"] },
          ],
        },
      },
    },
    { $project: { seller: 0 } },
    { $sort: { revenue: -1 } },
  ]);
};
