/**
 * PendingRequestSection
 * Shows pending message request actions (Accept/Block) or waiting state.
 *
 * A REQUEST CARRIES NO MESSAGE. The requester's side offers no
 * input: what they say comes after "accept", as ComposeScreen already states,
 * and the server refuses a message into a request not accepted yet.
 */

import React from "react";
import { View, Text, TouchableOpacity } from "react-native";
import { createStyles } from "./PendingRequestSection.styles";
import { useTheme } from "@/ui/theme";

interface PendingRequestSectionProps {
  // Request state
  isPendingRequest: boolean;
  isPendingAsSender: boolean;

  // User info
  otherUserName: string;

  // Actions
  onAccept: () => void;
  onBlock: () => void;
}

export function PendingRequestSection({
  isPendingRequest,
  isPendingAsSender,
  otherUserName,
  onAccept,
  onBlock,
}: PendingRequestSectionProps) {
  const { theme } = useTheme();
  const styles = createStyles(theme);

  // Recipient view: Accept/Block buttons
  if (isPendingRequest) {
    return (
      <View style={styles.container}>
        <Text style={styles.text}>{otherUserName} wants to send you a message</Text>
        <View style={styles.buttons}>
          <TouchableOpacity style={styles.acceptButton} onPress={onAccept}>
            <Text style={styles.acceptButtonText}>Accept</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.blockButton} onPress={onBlock}>
            <Text style={styles.blockButtonText}>Block</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  // Sender view: waiting for the recipient
  if (isPendingAsSender) {
    return (
      <View style={styles.container}>
        <Text style={styles.text}>Waiting for {otherUserName} to accept your message request</Text>
      </View>
    );
  }

  // Not a pending request - this shouldn't render
  return null;
}
