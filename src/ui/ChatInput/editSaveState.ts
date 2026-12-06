import { messageLengthState } from "@/shared/constants/messageLimits";

/**
 * What the edit field says about the text in it: the composer's
 * limit and the composer's behaviour. The field never truncates (a `maxLength`
 * drops the tail of a paste without a word); over the limit Save is refused and
 * the counter says by how much, as the composer's send is.
 */
export function editSaveState(
  content: string,
  initialContent: string,
  saving: boolean,
): { canSave: boolean; isOverLimit: boolean; showCounter: boolean; counter: string } {
  const { isOverLimit, showCounter, counter } = messageLengthState(content);
  const hasChanges = content.trim() !== initialContent && content.trim().length > 0;
  return { canSave: hasChanges && !saving && !isOverLimit, isOverLimit, showCounter, counter };
}
