import { Types } from "mongoose";
import { Courier } from "../courier/courier.model";
import { CourierStatus } from "../courier/courier.interface";
import { Order } from "../order/order.model";
import { OrderStatus } from "../order/order.interface";
import {
  anyDateIn,
  cancelledDate,
  confirmedDate,
  DateRange,
  doneDate,
  getPartialDates,
  inRange,
  isStatus,
} from "../order/order.metrics";
import { Product } from "../product/product.model";

/** Ids of the orders that had a parcel booked with a courier in the range. */
export const getBookedOrderIds = (range: DateRange) =>
  Courier.distinct("order", {
    createdAt: range,
    trackingCode: { $nin: [null, ""] },
    status: { $ne: CourierStatus.FAILED },
  });

interface Totals {
  orders: number;
  units: number;
  amount: number;
}

/**
 * Orders, units and amount per product for each metric. A metric is a
 * condition an order meets or not, so one order can count in several.
 */
const totalByProduct = async (match: any, metrics: Record<string, any>) => {
  const names = Object.keys(metrics);
  const sumWhere = (value: any, name: string) => ({
    $sum: { $cond: [`$is.${name}`, value, 0] },
  });

  const [result] = await Order.aggregate([
    { $match: { isDeleted: false, isPublished: true, ...match } },
    { $project: { products: 1, is: metrics } },
    {
      $facet: {
        orders: [
          {
            $group: {
              _id: null,
              ...Object.fromEntries(names.map((n) => [n, sumWhere(1, n)])),
            },
          },
        ],
        products: [
          { $unwind: "$products" },
          // First per order, so a product listed twice is still one order.
          {
            $group: {
              _id: { order: "$_id", product: "$products.product" },
              is: { $first: "$is" },
              units: { $sum: "$products.quantity" },
              amount: {
                $sum: { $multiply: ["$products.price", "$products.quantity"] },
              },
            },
          },
          {
            $group: {
              _id: "$_id.product",
              ...Object.fromEntries(
                names.flatMap((n) => [
                  [`${n}_orders`, sumWhere(1, n)],
                  [`${n}_units`, sumWhere("$units", n)],
                  [`${n}_amount`, sumWhere("$amount", n)],
                ]),
              ),
            },
          },
        ],
      },
    },
  ]);

  return { names, orders: result.orders[0] ?? {}, products: result.products };
};

/**
 * What happened to each product in the range. Sold means ordered, whatever
 * became of the order later; every other figure counts by its own date.
 */
const getProductMovement = async (query: Record<string, string>) => {
  const from = query.from ? new Date(query.from) : undefined;
  const to = query.to ? new Date(query.to) : undefined;
  // No dates means all time.
  const range: DateRange | undefined =
    from || to
      ? { ...(from && { $gte: from }), ...(to && { $lte: to }) }
      : undefined;

  const created = inRange("$createdAt", range);
  const createdWith = (status: OrderStatus) => ({
    $and: [created, isStatus(status)],
  });

  const partialDates = await getPartialDates(range);
  const done = inRange(doneDate(partialDates), range);

  // The same rule as the Sent to Courier card on the overview.
  const sentMatch = range
    ? { _id: { $in: await getBookedOrderIds(range) } }
    : { courierName: { $nin: [null, ""] } };

  const groups = await Promise.all([
    totalByProduct(
      sentMatch,
      {
        sent: { $literal: true },
        inTransit: { $eq: ["$deliveryStatus", "IN_TRANSIT"] },
      },
    ),
    totalByProduct(
      range
        ? { $or: anyDateIn(range, partialDates) }
        : {},
      {
        // Orders waiting for stock are apart, as on the orders page.
        sold: {
          $and: [created, { $not: isStatus(OrderStatus.WAITING_FOR_STOCK) }],
        },
        pending: createdWith(OrderStatus.PENDING),
        waiting: createdWith(OrderStatus.WAITING_FOR_STOCK),
        noResponse: createdWith(OrderStatus.NO_RESPONSE),
        confirmed: inRange(confirmedDate, range),
        completed: {
          $and: [done, isStatus(OrderStatus.COMPLETED)],
        },
        partial: {
          $and: [done, isStatus(OrderStatus.PARTIAL)],
        },
        cancelled: {
          $and: [
            inRange(cancelledDate, range),
            isStatus(OrderStatus.CANCELLED),
          ],
        },
      },
    ),
  ]);

  const summary: Record<string, Totals> = {};
  const byProduct = new Map<string, Record<string, Totals>>();

  for (const { names, orders, products } of groups) {
    for (const name of names) {
      summary[name] = { orders: orders[name] ?? 0, units: 0, amount: 0 };
    }

    for (const row of products) {
      for (const name of names) {
        const totals: Totals = {
          orders: row[`${name}_orders`],
          units: row[`${name}_units`],
          amount: row[`${name}_amount`],
        };
        if (!totals.orders) continue;

        summary[name].units += totals.units;
        summary[name].amount += totals.amount;

        const id = String(row._id);
        byProduct.set(id, { ...byProduct.get(id), [name]: totals });
      }
    }
  }

  const products = await Product.find({
    _id: {
      $in: [...byProduct.keys()]
        .filter((id) => Types.ObjectId.isValid(id))
        .map((id) => new Types.ObjectId(id)),
    },
  })
    .select("title images availableStock")
    .lean();
  const details = new Map(products.map((p) => [String(p._id), p]));

  return {
    summary,
    products: [...byProduct].map(([productId, totals]) => {
      const product = details.get(productId);

      return {
        productId,
        title: product?.title ?? "Deleted product",
        image: product?.images?.[0],
        availableStock: Math.max(product?.availableStock ?? 0, 0),
        totals,
      };
    }),
  };
};

export const DashboardProductService = { getProductMovement };
