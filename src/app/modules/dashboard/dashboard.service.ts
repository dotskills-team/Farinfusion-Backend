

import { Order } from "../order/order.model";
import { OrderStatus } from "../order/order.interface";
import { User } from "../user/user.model";
import { Product } from "../product/product.model";
import { Types } from "mongoose";
import AppError from "../../errorHelpers/appError";
import httpStatus from "http-status-codes";
import { Role } from "../user/user.interface";
import { getBookedOrderIds } from "./dashboard.products";
import {
  deliveredMatch,
  getPartialDates,
  getSalesPerformance,
  orderRevenue,
} from "../order/order.metrics";

const getDashboardOverview = async (
  userId: string,
  role: string,
  query: Record<string, string>,
) => {
  const queryObj: any = {};

  if (query["updatedAt[gte]"] || query["updatedAt[lte]"]) {
    queryObj.updatedAt = {};

    if (query["updatedAt[gte]"]) {
      queryObj.updatedAt.$gte = new Date(query["updatedAt[gte]"]);
    }

    if (query["updatedAt[lte]"]) {
      queryObj.updatedAt.$lte = new Date(query["updatedAt[lte]"]);
    }
  }

  if (query.orderStatus) {
    queryObj.orderStatus = query.orderStatus;
  }

  if (query.deliveryStatus) {
    queryObj.deliveryStatus = query.deliveryStatus;
  }

  // The date range arrives as updatedAt[...], but each figure uses its own date.
  const { updatedAt: dateRange, ...orderFilter } = queryObj;

  // Order counts go by the order date, like the orders page.
  let matchCondition: any = {
    isDeleted: false,
    isPublished: true,
    ...orderFilter,
    ...(dateRange && { createdAt: dateRange }),
  };

  const partialDates = await getPartialDates(dateRange);

  let staffPerformance = undefined;
  let myPerformance = undefined;

  // ---- Batch 1: independent queries. productCostAgg intentionally snapshots
  // matchCondition BEFORE the role-based mutations below (same as original order).
  const [productCostAgg, mySalaryUser, staffUsers] = await Promise.all([
    Order.aggregate([
      {
        $match: {
          isDeleted: false,
          isPublished: true,
          ...orderFilter,
          ...deliveredMatch(dateRange, partialDates),
        },
      },
      { $unwind: "$products" },
      {
        $lookup: {
          from: "products",
          localField: "products.product",
          foreignField: "_id",
          as: "productData",
        },
      },
      { $unwind: "$productData" },
      {
        $group: {
          _id: null,
          totalCost: {
            $sum: {
              $multiply: [
                "$products.quantity",
                {
                  // Cost saved on the order; older orders have none.
                  $ifNull: [
                    "$products.buyingPrice",
                    { $ifNull: ["$productData.buyingPrice", 0] },
                  ],
                },
              ],
            },
          },
        },
      },
    ]),
    role === Role.GENERALSTAFF ? User.findById(userId) : Promise.resolve(null),
    User.find({
      role: { $in: ["ADMIN", "MANAGER", "MODERATOR", "TELESALES"] },
      isDeleted: false,
    }),
  ]);

  const mySalary = mySalaryUser?.salary || 0;

  // ---- Role-based matchCondition mutation must stay sequential: later queries
  // depend on the final matchCondition value.
  if (role === Role.CUSTOMER) {
    const user = await User.findById(userId);
    if (!user) throw new AppError(httpStatus.NOT_FOUND, "User not found");

    matchCondition["billingDetails.email"] = user.email;
  }

  if ([Role.MODERATOR].includes(role as Role)) {
    matchCondition.seller = new Types.ObjectId(userId);
  }

  // Courier cards count orders by the day a parcel was booked. updatedAt moves
  // whenever the order changes, so it cannot tell when an order was sent.
  const { createdAt: _orderDates, ...undatedMatch } = matchCondition;
  const sentToCourierMatch = { ...undatedMatch };

  if (dateRange) {
    const bookedOrderIds = await getBookedOrderIds(dateRange);
    sentToCourierMatch._id = { $in: bookedOrderIds };
  } else {
    sentToCourierMatch.courierName = { $nin: [null, ""] };
  }

  // ---- Date-range bookkeeping (pure computation, no I/O) ----
  const startDate = query["updatedAt[gte]"]
    ? new Date(query["updatedAt[gte]"])
    : new Date(new Date().setDate(1));

  const endDate = query["updatedAt[lte]"]
    ? new Date(query["updatedAt[lte]"])
    : new Date();

  const diffTime = Math.abs(endDate.getTime() - startDate.getTime());
  const totalDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24)) + 1;

  const totalMonthlySalary = staffUsers.reduce(
    (sum, user) => sum + (user.salary || user.commissionSalary || 0),
    0,
  );

  const dailySalary = totalMonthlySalary / 30;
  const staffSalaryForPeriod = dailySalary * totalDays;

  const confirmedMatch = {
    ...matchCondition,
    orderStatus: "CONFIRMED",
  };

  // ---- Role-conditional promises (built now, resolved in the big batch below) ----
  const staffEarningsPromise =
    role === Role.ADMIN
      ? Order.aggregate([
        {
          $match: {
            isDeleted: false,
            isPublished: true,
            orderStatus: { $in: ["COMPLETED", "PARTIAL"] },
            deliveryStatus: { $in: ["DELIVERED", "PARTIAL"] },
            ...queryObj,
          },
        },
        {
          $addFields: {
            orderValue: {
              $max: [
                {
                  $subtract: ["$total", { $ifNull: ["$shippingCost", 0] }],
                },
                0,
              ],
            },
          },
        },
        {
          $lookup: {
            from: "users",
            localField: "seller",
            foreignField: "_id",
            as: "seller",
          },
        },
        {
          $unwind: {
            path: "$seller",
            preserveNullAndEmptyArrays: false,
          },
        },
        {
          $addFields: {
            perOrderSalary: {
              $cond: [
                { $gt: ["$seller.commissionSalary", 0] },
                "$seller.commissionSalary",
                0,
              ],
            },
          },
        },
        {
          $group: {
            _id: "$seller._id",
            sellerName: { $first: "$seller.name" },
            phone: { $first: "$seller.phone" },
            totalOrders: { $sum: 1 },
            totalOrderValue: { $sum: "$orderValue" },
            totalEarnings: { $sum: "$perOrderSalary" },
            avgPerOrderSalary: { $avg: "$perOrderSalary" },
          },
        },
        { $sort: { totalEarnings: -1 } },
      ])
      : Promise.resolve(undefined);

  const totalUsersPromise =
    role === Role.ADMIN ? User.countDocuments() : Promise.resolve(undefined);

  const totalProductsPromise =
    role === Role.ADMIN
      ? Product.countDocuments({ isDeleted: false })
      : Promise.resolve(undefined);

  const staffPerformancePromise = [Role.ADMIN, Role.MANAGER].includes(
    role as Role,
  )
    ? getSalesPerformance({
      range: dateRange,
      partialDates,
      filter: orderFilter,
    })
    : Promise.resolve(undefined);

  const myPerformancePromise = [
    Role.MODERATOR,
    Role.GENERALSTAFF,
    Role.TELESALES,
  ].includes(role as Role)
    ? getSalesPerformance({
      range: dateRange,
      partialDates,
      sellerId: userId,
      filter: orderFilter,
    })
    : Promise.resolve(undefined);

  // ---- Batch 2: everything that depends on the final matchCondition, plus
  // the role-conditional promises above. All independent of each other.
  const [
    totalOrders,
    orderStatsAgg,
    courierAssignedCount,
    totalSentToCourierCount,
    inTransitCount,
    noResponseCount,
    revenueAgg,
    recentOrders,
    topProducts,
    confirmedProducts,
    staffEarnings,
    totalUsers,
    totalProducts,
    staffPerformanceResult,
    myPerformanceResult,
    confirmedProductOrders,
  ] = await Promise.all([
    // Orders waiting for stock are listed apart, here and on the orders page.
    Order.countDocuments({
      ...matchCondition,
      orderStatus: orderFilter.orderStatus || {
        $ne: OrderStatus.WAITING_FOR_STOCK,
      },
    }),
    Order.aggregate([
      { $match: matchCondition },
      { $group: { _id: "$orderStatus", count: { $sum: 1 } } },
    ]),
    Order.countDocuments({
      ...sentToCourierMatch,
      deliveryStatus: "COURIERASSIGNED",
    }),
    Order.countDocuments(sentToCourierMatch),
    Order.countDocuments({
      ...sentToCourierMatch,
      deliveryStatus: "IN_TRANSIT",
    }),
    Order.countDocuments({ ...matchCondition, deliveryStatus: "NO_RESPONSE" }),
    Order.aggregate([
      {
        $match: { ...undatedMatch, ...deliveredMatch(dateRange, partialDates) },
      },
      {
        $group: {
          _id: null,
          total: { $sum: orderRevenue },
        },
      },
    ]),
    Order.find(matchCondition)
      .sort({ createdAt: -1 })
      .limit(5)
      .populate("customer", "name email")
      .populate("seller", "name email"),
    Order.aggregate([
      {
        $match: {
          isDeleted: false,
          isPublished: true,
          ...deliveredMatch(dateRange, partialDates),
          orderStatus: "COMPLETED",
          deliveryStatus: "DELIVERED",
          ...orderFilter,
        },
      },
      { $unwind: "$products" },
      {
        $group: {
          _id: "$products.product",
          totalSoldInPeriod: { $sum: "$products.quantity" },
          totalRevenueInPeriod: {
            $sum: { $multiply: ["$products.price", "$products.quantity"] },
          },
          orderCount: { $sum: 1 },
        },
      },
      { $sort: { totalSoldInPeriod: -1 } },
      {
        $lookup: {
          from: "products",
          localField: "_id",
          foreignField: "_id",
          as: "product",
        },
      },
      {
        $unwind: { path: "$product", preserveNullAndEmptyArrays: false },
      },
      {
        $addFields: {
          availableStock: {
            $max: [{ $ifNull: ["$product.availableStock", 0] }, 0],
          },
        },
      },
      {
        $project: {
          productId: "$product._id",
          title: "$product.title",
          price: "$product.price",
          discountPrice: "$product.discountPrice",
          buyingPrice: "$product.buyingPrice",
          images: "$product.images",
          availableStock: 1,
          totalSoldInPeriod: 1,
          totalRevenueInPeriod: 1,
          orderCount: 1,
        },
      },
    ]),
    Order.aggregate([
      { $match: confirmedMatch },
      { $unwind: "$products" },
      {
        $group: {
          _id: "$products.product",
          totalSoldInPeriod: { $sum: "$products.quantity" },
          totalRevenueInPeriod: {
            $sum: { $multiply: ["$products.price", "$products.quantity"] },
          },
          orderCount: { $sum: 1 },
        },
      },
      { $sort: { totalSoldInPeriod: -1 } },
      {
        $lookup: {
          from: "products",
          localField: "_id",
          foreignField: "_id",
          as: "product",
        },
      },
      { $unwind: { path: "$product", preserveNullAndEmptyArrays: false } },
      {
        $addFields: {
          availableStock: {
            $max: [{ $ifNull: ["$product.availableStock", 0] }, 0],
          },
        },
      },
      {
        $project: {
          productId: "$product._id",
          title: "$product.title",
          price: "$product.price",
          discountPrice: "$product.discountPrice",
          buyingPrice: "$product.buyingPrice",
          images: "$product.images",
          availableStock: 1,
          totalSold: { $sum: "$products.quantity" },
          totalSoldInPeriod: 1,
          totalRevenueInPeriod: 1,
          orderCount: 1,
        },
      },
    ]),
    staffEarningsPromise,
    totalUsersPromise,
    totalProductsPromise,
    staffPerformancePromise,
    myPerformancePromise,
    Order.countDocuments(confirmedMatch),
  ]);

  staffPerformance = staffPerformanceResult;

  myPerformance = [Role.MODERATOR, Role.GENERALSTAFF, Role.TELESALES].includes(
    role as Role,
  )
    ? myPerformanceResult?.[0] || {
      totalOrders: 0,
      pendingOrders: 0,
      confirmedOrders: 0,
      completedOrders: 0,
      cancelledOrders: 0,
      partialOrders: 0,
      waitingOrders: 0,
      revenue: 0,
      totalCommission: 0,
      commissionPerOrder:
        (await User.findById(userId).select("commissionSalary"))
          ?.commissionSalary || 0,
    }
    : undefined;

  const orderStats = {
    PENDING: 0,
    CONFIRMED: 0,
    COMPLETED: 0,
    CANCELLED: 0,
    PARTIAL: 0,
    WAITING_FOR_STOCK: 0,
    COURIER_ASSIGNED: courierAssignedCount,
    IN_TRANSIT: inTransitCount,
    NO_RESPONSE: noResponseCount,
  };
  orderStatsAgg.forEach((item) => {
    orderStats[item._id as keyof typeof orderStats] = item.count;
  });

  const totalProductCost = productCostAgg[0]?.totalCost || 0;
  const totalRevenue = revenueAgg[0]?.total || 0;
  const totalCost = totalProductCost;
  const netProfit = totalRevenue - totalCost;

  return {
    totalOrders,
    totalRevenue,
    totalUsers,
    totalProducts,
    orderStats,
    totalSentToCourier: totalSentToCourierCount,
    staffEarnings,

    staffPerformance,
    myPerformance,
    mySalary,
    topProducts,
    confirmedProducts,
    confirmedProductOrders,
    totalCost: totalProductCost,
    totalSalary: staffSalaryForPeriod,
    netProfit,
    recentOrders,
    role,
  };
};

export const DashboardService = {
  getDashboardOverview,
};