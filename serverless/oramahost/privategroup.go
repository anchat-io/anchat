package oramahost

// PrivateGroupNotOnServer is the name every refusal of a private group carries
// (migration 0212): the creator of a group and of a room answer
// it as an error code, and the schema's triggers `no_private_membership` and
// `no_private_conversation` raise it as their message under any other statement
// that would make one. A private group is the members' own — their phones hold
// its members, roles, bans and chain, and its messages are sealed deposits
// through doors — so the server has no row to give it. Final: asked again, it
// is refused again. The client reads it as `PRIVATE_GROUP_NOT_ON_SERVER`
// (src/infrastructure/sync/types.ts).
const PrivateGroupNotOnServer = "PRIVATE_GROUP_NOT_ON_SERVER"
