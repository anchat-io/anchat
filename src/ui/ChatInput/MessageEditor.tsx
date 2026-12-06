/**
 * MessageEditor — editing a sent message, on the full-screen editor.
 *
 * Edit from the message menu opens `ExpandedComposer` — the screen the
 * composer's expand button opens — in its edit mode, prefilled with the
 * message's text. It replaced a small edit dialog that sat
 * over an open keyboard and misbehaved there; there is no other editor.
 *
 * `ExpandedComposer` owns no state, so the edit's text lives here, apart from
 * the composer's draft: closing the editor leaves the composer exactly as it
 * was. What an edit may be is unchanged: the composer's limit and behaviour
 * (`editSaveState`), and Save stays off until its save settles,
 * so one edit cannot be saved twice while the first is still encrypting. Who may edit what, and for how long, is decided before this opens
 * (`canEditMessage`) and again by the edit use case behind `onSave`.
 */

import React, { useLayoutEffect, useRef, useState } from "react";
import { ExpandedComposer } from "./ExpandedComposer";
import { editSaveState } from "./editSaveState";

interface MessageEditorProps {
  visible: boolean;
  initialContent: string;
  /** Awaited: Save stays disabled until it settles. */
  onSave: (newContent: string) => void | Promise<void>;
  onCancel: () => void;
}

export function MessageEditor({ visible, initialContent, onSave, onCancel }: MessageEditorProps) {
  const [content, setContent] = useState(initialContent);
  const [saving, setSaving] = useState(false);
  // The guard itself is a ref: two taps in one frame both read the same render's
  // `saving` and would both start a save.
  const savingRef = useRef(false);

  // Before the first paint of an opening editor, so it never shows the text of
  // the edit before it.
  useLayoutEffect(() => {
    if (visible) {
      setContent(initialContent);
      setSaving(false);
      savingRef.current = false;
    }
  }, [visible, initialContent]);

  const handleSave = async () => {
    if (savingRef.current || editSaveState(content, initialContent, false).isOverLimit) return;
    const trimmedContent = content.trim();
    if (trimmedContent && trimmedContent !== initialContent) {
      savingRef.current = true;
      setSaving(true);
      try {
        await onSave(trimmedContent);
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    } else {
      onCancel();
    }
  };

  const { canSave, isOverLimit, showCounter, counter } = editSaveState(
    content,
    initialContent,
    saving,
  );
  // Not while a save is in flight: its completion closes the editor and clears
  // the message being edited, which would take a NEW edit opened meanwhile
  // with it.
  const cancel = () => {
    if (!savingRef.current) onCancel();
  };

  return (
    <ExpandedComposer
      mode="edit"
      visible={visible}
      onClose={cancel}
      value={content}
      onChangeText={setContent}
      onSend={() => void handleSave()}
      sendDisabled={!canSave}
      busy={saving}
      showCounter={showCounter}
      isOverLimit={isOverLimit}
      counterValue={counter}
      placeholder="Enter message..."
    />
  );
}
