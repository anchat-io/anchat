/**
 * The small own avatar in the Settings title panel (GlassHeader `titleAvatar`),
 * just left of "Settings": its slot opens and it fades and grows in as the hero's
 * avatar scrolls up under the bar (`titleAvatarScroll.ts`), on the UI thread. The
 * name never goes into the bar; only the avatar.
 *
 * The avatar is inside its `PrivacyShield` (`TitleAvatarSlot`), as on the page.
 */

import React from "react";
import type { SharedValue } from "react-native-reanimated";
import { UserAvatar } from "@/ui";
import { TitleAvatarSlot } from "@/ui/ProfileIdentityCard/TitleAvatarSlot";
import { TITLE_AVATAR_SIZE } from "@/ui/ProfileIdentityCard/titleAvatarScroll";
import type { User } from "@/domain/user";
import { ownAvatarOf } from "@/shared/ownAvatar";
import { pendingAvatarCopyPathFor } from "@/shared/mediaPaths";

export interface OwnTitleAvatarProps {
  user: User;
  /** The page's scroll offset. */
  scrollY: SharedValue<number>;
  /** The scroll range over which it comes in (`titleAvatarRange`). */
  from: number;
  to: number;
}

export function OwnTitleAvatar({ user, scrollY, from, to }: OwnTitleAvatarProps) {
  const own = ownAvatarOf(user);
  const pendingAvatarFile =
    user.user_id && user.avatar_pending_id
      ? pendingAvatarCopyPathFor(user.user_id, user.avatar_pending_id)
      : null;
  const picture = (
    <UserAvatar
      displayName={user.display_name}
      avatarUrl={own.avatarUrl ?? null}
      encryptionKey={own.avatarEncryptionKey}
      isUserAvatar={!!own.avatarEncryptionKey && !!own.avatarUrl}
      pendingFileUri={pendingAvatarFile}
      userId={user.user_id}
      size={TITLE_AVATAR_SIZE}
    />
  );

  return <TitleAvatarSlot picture={picture} scrollY={scrollY} from={from} to={to} />;
}
