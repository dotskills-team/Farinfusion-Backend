export interface IShopAssistantTurn {
  role: "user" | "model";
  text: string;
}

export interface IShopAssistantChatRequest {
  message: string;
  history?: IShopAssistantTurn[];
}

/** A product as the assistant knows it. Only public fields: never buyingPrice or stock counts. */
export interface ICatalogProduct {
  _id: string;
  slug: string;
  title: string;
  brand?: string;
  categories: string[];
  size?: string;
  price: number;
  discountPrice?: number;
  ratings?: number;
  reviewCount: number;
  /** Short excerpt that goes into every prompt. */
  description: string;
  /** Full plain-text description, sent only when the customer asks about this product. */
  fullDescription: string;
  images: string[];
  availableStock: number;
}

/** What the storefront needs to show a product card and add it to the cart. */
export interface IShopAssistantProduct {
  _id: string;
  slug: string;
  title: string;
  brand?: string;
  size?: string;
  price: number;
  discountPrice?: number;
  images: string[];
  availableStock: number;
}

export interface IShopAssistantChatResponse {
  reply: string;
  products: IShopAssistantProduct[];
  /** Short answers or follow-up questions the customer can tap to send. */
  quickReplies: string[];
}
