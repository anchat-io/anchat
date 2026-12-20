/**
 * What the login screen says when a link was opened with no account signed in
 * (`OpenedLinkNotice`), per kind of link. Pure, so the copy is held by a spec
 * without rendering. It names no group and shows no code.
 */

export const OPENED_LINK_COPY = {
  group: {
    title: "You need an account to open this group",
    body: "Create an account or log in. AnChat will open the group right after.",
  },
  friend: {
    title: "You need an account to add a friend",
    body: "Create an account or log in. AnChat will open the code right after.",
  },
} as const;
