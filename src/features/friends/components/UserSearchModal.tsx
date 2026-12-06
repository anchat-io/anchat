/**
 * User Search Modal Component
 * Search for users to create new conversations or group chats, over the screen
 * that opens it. The search itself is `UserSearchPanel` (one implementation, also
 * the body of the Add friend → Search screen); this is only its `AppModal` host.
 */

import React, { useRef } from "react";
import { AppModal } from "@/ui";
import {
  UserSearchPanel,
  type UserSearchPanelHandle,
  type UserSearchPanelProps,
} from "./UserSearchPanel";

interface UserSearchModalProps extends Omit<UserSearchPanelProps, "active" | "onDone"> {
  visible: boolean;
  onClose: () => void;
  title?: string;
}

export function UserSearchModal({
  visible,
  onClose,
  title = "Add Friend",
  ...panelProps
}: UserSearchModalProps) {
  const panel = useRef<UserSearchPanelHandle>(null);

  // Closed from outside the panel (the Close button, the hardware back): the
  // panel drops its lookup and clears itself, as a confirmed selection does.
  const handleClose = () => {
    panel.current?.reset();
    onClose();
  };

  return (
    <AppModal visible={visible} onClose={handleClose} title={title}>
      <UserSearchPanel ref={panel} active={visible} onDone={onClose} {...panelProps} />
    </AppModal>
  );
}
