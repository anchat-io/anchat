/**
 * Subscription / Tier types
 */

export type Tier = "FREE" | "PREMIUM" | "VIP";

export type { LineState, Subscription, SubscriptionSource } from "@/domain/subscription/line";

export type SubscriptionState = "ACTIVE" | "GRACE" | "EXPIRED";
