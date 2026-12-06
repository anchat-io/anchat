/**
 * Date Helper Utilities
 * Functions for working with dates in messages
 */

import type { Message } from "@/db/types";

export interface MessageWithDateSeparator {
  type: "message" | "date_separator" | "unread_separator";
  data: Message | Date | null;
  key: string;
}

/**
 * Get the date from a message's sent_at timestamp
 */
const getMessageDate = (message: Message): Date => {
  const timestamp = message.sent_at ? new Date(message.sent_at) : new Date();
  // Return date at start of day (00:00:00)
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  return date;
};

/**
 * Check if two dates are the same day
 */
const isSameDay = (date1: Date, date2: Date): boolean => {
  return (
    date1.getFullYear() === date2.getFullYear() &&
    date1.getMonth() === date2.getMonth() &&
    date1.getDate() === date2.getDate()
  );
};

/**
 * Convert a flat list of messages to a list with date separators
 * Messages should be in reverse chronological order (newest first)
 * For inverted FlatList, date separators are added AFTER messages so they appear ABOVE
 */
export const getMessagesWithDateSeparators = (messages: Message[]): MessageWithDateSeparator[] => {
  if (messages.length === 0) {
    return [];
  }

  // De-duplicate messages by message_id to prevent React key errors
  const seenIds = new Set<string>();
  const uniqueMessages = messages.filter(msg => {
    if (!msg.message_id || seenIds.has(msg.message_id)) {
      return false;
    }
    seenIds.add(msg.message_id);
    return true;
  });

  const result: MessageWithDateSeparator[] = [];

  for (let i = 0; i < uniqueMessages.length; i++) {
    const message = uniqueMessages[i];
    const currentMessageDate = getMessageDate(message);

    // Add the message first
    result.push({
      type: "message",
      data: message,
      key: message.message_id ?? "",
    });

    // Add date separator AFTER the message if next message is from a different day
    // (or if this is the last message)
    const isLastMessage = i === uniqueMessages.length - 1;
    const nextMessage = !isLastMessage ? uniqueMessages[i + 1] : null;
    const nextMessageDate = nextMessage ? getMessageDate(nextMessage) : null;

    if (isLastMessage || (nextMessageDate && !isSameDay(currentMessageDate, nextMessageDate))) {
      // Use message_id in key to ensure uniqueness even if same date appears multiple times
      result.push({
        type: "date_separator",
        data: currentMessageDate,
        key: `date-${currentMessageDate.getTime()}-${message.message_id}`,
      });
    }
  }

  return result;
};
