/**
 * NoticeBanner
 *
 * A trial notice on top of the Chats list, closable the way the requests row is
 * (both are the shared `ClosableCard`). The X records the close
 * (`dismissNoticeBanners`) and nothing else: the notice stays in the Notices
 * list. A tap opens the Plans screen on a plans notice's tier, and otherwise
 * the Notices list, where a group button lives on the card only
 * (`noticeBannerTap`). Same in
 * every build: what the Plans screen sells is the build's payment channel's.
 */

import React from "react";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { ClosableCard } from "@/ui/ClosableCard";
import { plansHref } from "@/features/plans/plansRoute";
import { noticeBannerTap, type Notice } from "../notices";

interface NoticeBannerProps {
  notice: Notice;
  onClose: () => void;
}

export function NoticeBanner({ notice, onClose }: NoticeBannerProps) {
  const router = useGuardedRouter();
  const { cta, target } = noticeBannerTap(notice);
  return (
    <ClosableCard
      icon="bell.fill"
      title={notice.title}
      detail={notice.body}
      cta={cta}
      onPress={() => {
        if (target.kind === "plans") router.push(plansHref(target.tier));
        else router.push("/notices");
      }}
      onClose={onClose}
      accessibilityLabel={`${notice.title}, ${notice.body}`}
      closeAccessibilityLabel="Close notice"
    />
  );
}
