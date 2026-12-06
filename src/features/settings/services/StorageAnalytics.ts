/**
 * StorageAnalytics
 * Provides storage usage breakdown and health metrics
 */

import persistentCache from "@/shared/persistentCache";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";

export interface StorageBreakdown {
  total: number;
  byType: {
    image: number;
    video: number;
    audio: number;
    document: number;
  };
  itemCounts?: {
    image: number;
    video: number;
    audio: number;
    document: number;
  };
  byConversation: ConversationStorage[];
}

interface ConversationStorage {
  conversationId: string;
  name: string;
  avatarUrl?: string;
  conversationType?: "DIRECT" | "GROUP" | "CHANNEL";
  size: number;
  mediaCount: number;
}

export interface StorageHealth {
  score: "healthy" | "warning" | "critical";
  usedBytes: number;
  maxBytes: number;
  percentage: number;
}

/**
 * Get storage breakdown by type and conversation
 */
export async function getStorageBreakdown(): Promise<StorageBreakdown> {
  const byType = await persistentCache.getSizeByType();
  const itemCounts = await persistentCache.getCountByType();
  const byConversationMap = await persistentCache.getSizeByConversation();

  // Get conversation names from database
  const conversationStorages: ConversationStorage[] = [];

  try {
    const infra = getLocalFirstInfra();

    for (const [conversationId, { size, count }] of byConversationMap.entries()) {
      if (conversationId === "unknown") {
        conversationStorages.push({
          conversationId: "unknown",
          name: "Other",
          size,
          mediaCount: count,
        });
        continue;
      }

      // Fetch conversation details
      const conversations = await infra.db.getAll<{
        name: string;
        avatar_url: string;
        conversation_type: "DIRECT" | "GROUP" | "CHANNEL";
      }>(
        `SELECT name, avatar_url, conversation_type FROM conversations WHERE conversation_id = ?`,
        [conversationId],
      );

      const conv = conversations[0];
      conversationStorages.push({
        conversationId,
        name: conv?.name || "Unknown",
        avatarUrl: conv?.avatar_url,
        conversationType: conv?.conversation_type,
        size,
        mediaCount: count,
      });
    }
  } catch (error) {
    console.warn("[StorageAnalytics] Error fetching conversation details:", error);
    // Return without conversation names
    for (const [conversationId, { size, count }] of byConversationMap.entries()) {
      conversationStorages.push({
        conversationId,
        name: conversationId === "unknown" ? "Other" : conversationId.slice(0, 8),
        size,
        mediaCount: count,
      });
    }
  }

  // Sort by size descending
  conversationStorages.sort((a, b) => b.size - a.size);

  const total = byType.image + byType.video + byType.audio + byType.document;

  return {
    total,
    byType,
    itemCounts,
    byConversation: conversationStorages,
  };
}

/**
 * Get storage health based on usage vs max
 */
export async function getStorageHealth(maxBytes: number): Promise<StorageHealth> {
  const totalSize = await persistentCache.getTotalSize();
  const percentage = maxBytes > 0 ? (totalSize / maxBytes) * 100 : 0;

  let score: StorageHealth["score"];
  if (percentage < 70) {
    score = "healthy";
  } else if (percentage < 90) {
    score = "warning";
  } else {
    score = "critical";
  }

  return {
    score,
    usedBytes: totalSize,
    maxBytes,
    percentage,
  };
}

/**
 * Format bytes to human readable string
 */
export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}
