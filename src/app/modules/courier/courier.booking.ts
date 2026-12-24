/* eslint-disable @typescript-eslint/no-explicit-any */
import httpStatus from "http-status-codes";
import AppError from "../../errorHelpers/appError";
import { Order } from "../order/order.model";
import { Role } from "../user/user.interface";
import {
  CourierDeliveryStatus,
  CourierName,
  CourierStatus,
} from "./courier.interface";
import { Courier } from "./courier.model";
import { getCourierProvider } from "./providers/courier.factory";

// Longer than any booking request takes, so only a crashed one expires.
const BOOKING_LOCK_MS = 5 * 60 * 1000;

interface BookingOptions {
  // The user says the old parcel is gone, although the courier could not
  // confirm it (for example it was deleted in the courier's own panel).
  confirmReplace?: boolean;
  role?: string;
}

const assertPreviousParcelsClosed = async (
  previous: any[],
  { confirmReplace, role }: BookingOptions,
) => {
  for (const parcel of previous) {
    let liveStatus: CourierDeliveryStatus | null = null;

    try {
      const provider = getCourierProvider(parcel.courierName);
      liveStatus = await provider.getLiveStatus(parcel);
    } catch {
      liveStatus = null;
    }

    const label = `${parcel.courierName} parcel ${parcel.trackingCode}`;

    if (liveStatus === CourierDeliveryStatus.CANCELLED) {
      continue;
    }

    if (liveStatus) {
      throw new AppError(
        httpStatus.CONFLICT,
        `${label} is still active (${liveStatus}). Cancel it in the courier panel first, then assign again.`,
      );
    }

    if (role !== Role.ADMIN) {
      throw new AppError(
        httpStatus.CONFLICT,
        `Could not check ${label}. Ask an admin to reassign this order.`,
      );
    }

    if (!confirmReplace) {
      // 428 tells the client that an admin may confirm and try again.
      throw new AppError(
        httpStatus.PRECONDITION_REQUIRED,
        `Could not check ${label}. Continue only if it is already cancelled or deleted in the courier panel.`,
      );
    }
  }
};

export const bookCourier = async (
  orderId: string,
  courierName: CourierName,
  options: BookingOptions = {},
) => {
  const now = new Date();

  // Atomic, so two requests for the same order cannot both get through.
  const locked = await Order.findOneAndUpdate(
    {
      _id: orderId,
      $or: [
        { courierBookingLockedAt: null },
        {
          courierBookingLockedAt: {
            $lt: new Date(now.getTime() - BOOKING_LOCK_MS),
          },
        },
      ],
    },
    { $set: { courierBookingLockedAt: now } },
    { timestamps: false },
  ).select("_id");

  if (!locked) {
    if (!(await Order.exists({ _id: orderId }))) {
      throw new AppError(httpStatus.NOT_FOUND, "Order not found");
    }

    throw new AppError(
      httpStatus.CONFLICT,
      "This order is already being sent to a courier. Please wait a moment.",
    );
  }

  try {
    const previous = await Courier.find({
      order: orderId,
      trackingCode: { $nin: [null, ""] },
      status: { $ne: CourierStatus.FAILED },
      deliveryStatus: { $ne: CourierDeliveryStatus.CANCELLED },
      replacedAt: null,
    });

    await assertPreviousParcelsClosed(previous, options);

    const provider = getCourierProvider(courierName);
    const result = await provider.createCourier(orderId);

    if (previous.length) {
      await Courier.updateMany(
        { _id: { $in: previous.map((parcel) => parcel._id) } },
        {
          $set: {
            deliveryStatus: CourierDeliveryStatus.CANCELLED,
            replacedAt: new Date(),
          },
        },
      );
    }

    return result;
  } finally {
    await Order.updateOne(
      { _id: orderId, courierBookingLockedAt: now },
      { $unset: { courierBookingLockedAt: 1 } },
      { timestamps: false },
    );
  }
};
