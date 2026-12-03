import express from "express";
import { ShopAssistantControllers } from "./shopAssistant.controller";
import { shopAssistantRateLimit } from "./shopAssistant.rateLimit";

const router = express.Router();

// Public: storefront visitors use it without logging in.
router.post(
  "/chat",
  shopAssistantRateLimit,
  ShopAssistantControllers.validateChatBody,
  ShopAssistantControllers.chat,
);

export const shopAssistantRoutes = router;
