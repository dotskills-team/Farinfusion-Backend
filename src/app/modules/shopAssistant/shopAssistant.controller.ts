import { NextFunction, Request, Response } from "express";
import httpStatus from "http-status-codes";
import { catchAsync } from "../../utils/catchAsync";
import { sendResponse } from "../../utils/sendResponse";
import { ShopAssistantService } from "./shopAssistant.service";
import { shopAssistantChatZodSchema } from "./shopAssistant.validation";

/**
 * Validates the body without logging it. The shared validateRequest
 * middleware prints req.body, and customer chats should not end up in logs.
 */
const validateChatBody = async (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  try {
    req.body = await shopAssistantChatZodSchema.parseAsync(req.body);
    next();
  } catch (error) {
    next(error);
  }
};

const chat = catchAsync(async (req: Request, res: Response) => {
  const result = await ShopAssistantService.chat(req.body);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: "Shop assistant reply generated",
    data: result,
  });
});

export const ShopAssistantControllers = {
  validateChatBody,
  chat,
};
