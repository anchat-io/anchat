import type { User } from "@/db/types";

/**
 * The `user.create` request: the account and all of its
 * addresses, written by the server in one commit. Pure — built here, sent by
 * `useUsers.createUser`, and testable without the app around it.
 *
 * THE USERNAME IS THE ONLY PROFILE FIELD IT CARRIES: the server stores its keyed tag and nothing else about a person.
 * The display name, bio and avatar are an encrypted profile the DEVICE publishes
 * (`profile.publish`, queued in the signup's own transaction), so none of them
 * is in this request, in the `user.created` event it produces, or in the
 * events log that keeps it for a week.
 */

export interface CreateUserData {
  username: string;
}

/** An address friends send the account transfers to. */
export interface ReceiveAddress {
  chainType: "ETH" | "BTC";
  walletAddress: string;
}

/**
 * The account's addresses at signup, all written by `user.create` in one
 * commit. The Solana address is the account: it signed in, and
 * identity, tier and payouts are read from it alone. The others are receive
 * addresses for transfers, which decide nothing.
 */
export interface WalletInfo {
  solanaAddress: string;
  signature?: string;
  receiveAddresses: ReceiveAddress[];
}

/** The `user.create` payload: one commit for the account's addresses. */
export type UserCreateRequest = {
  user_id: string;
  username: string;
  wallet_id: string;
  wallet_address: string;
  chain_type: "SOL";
  wallet_signature: string;
  receive_addresses: { wallet_id: string; chain_type: "ETH" | "BTC"; wallet_address: string }[];
};

/**
 * The account's time is the server's: the request carries none, and
 * the answer says what the server stamped.
 */
export function userCreateRequest(
  userData: CreateUserData,
  walletInfo: WalletInfo,
  newId: () => string,
): UserCreateRequest {
  return {
    user_id: newId(),
    username: userData.username,
    wallet_id: newId(),
    wallet_address: walletInfo.solanaAddress,
    chain_type: "SOL",
    wallet_signature: walletInfo.signature || "",
    receive_addresses: walletInfo.receiveAddresses.map(a => ({
      wallet_id: newId(),
      chain_type: a.chainType,
      wallet_address: a.walletAddress,
    })),
  };
}

/**
 * What `user.create` answers: a new account, or the one this wallet already is.
 * Either way no profile field (the server holds none): a resumed account is
 * answered with its own ids and lifecycle.
 */
export type UserCreateAnswer = {
  user_id: string;
  /** A new account's time, as the server stamped it. */
  created_at?: string;
  resumed?: boolean;
  /** The resumed account's own row: ids and lifecycle only. */
  user?: {
    user_id: string;
    is_active?: number;
    created_at?: string;
    updated_at?: string;
  };
};

/**
 * The account the signup ended in, from ONE source: this request for a new
 * account, the server's row for a resumed one — never the resumed account's id
 * with a lifecycle this attempt made up.
 *
 * A RESUMED account's username is the one typed this attempt: the server holds
 * only its tag and cannot say it back. The signup seed keeps a name the local row
 * already holds (useAuthFlow), so a resumed signup on the same device never
 * renames the account to a mistyped one.
 */
export function userFromCreateAnswer(request: UserCreateRequest, answer: UserCreateAnswer): User {
  if (answer.resumed) {
    const row = answer.user;
    if (!row || row.user_id !== answer.user_id) {
      throw new Error("user.create resumed an account without its row");
    }
    return {
      user_id: row.user_id,
      username: request.username,
      // The display name starts as the username (the local seed does the same);
      // the server holds none.
      display_name: request.username,
      created_at: row.created_at,
      updated_at: row.updated_at,
      is_active: row.is_active === 1,
    };
  }
  if (!answer.created_at) throw new Error("user.create answered a new account without its time");
  return {
    user_id: request.user_id,
    username: request.username,
    display_name: request.username,
    created_at: answer.created_at,
    updated_at: answer.created_at,
    // As the server writes it: active once the recovery phrase is set up
    // (user.finalize).
    is_active: false,
    status: "ONLINE",
  };
}
