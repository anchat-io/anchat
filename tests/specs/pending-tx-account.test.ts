/**
 * A device's pending sends are kept per account: the wallet
 * shows, and the watcher looks up, only the signed-in account's sends — never
 * another account's under it, nor with its session — and a send lands with the
 * account that made it, even when its answer arrives after a switch.
 * src/features/wallet/state/pendingTxStore.ts.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  pendingTxStorageKey,
  pendingTxStore,
  trackTransaction,
} from "@/features/wallet/state/pendingTxStore";

const send = (rootId: string, hash: string) =>
  trackTransaction({
    rootId,
    hash,
    chain: "ethereum",
    kind: "send",
    amount: "0.01",
    tokenSymbol: "ETH",
    recipientAddress: "0x0000000000000000000000000000000000000001",
  });

/** The debounced write and any async add land. */
const settle = () => new Promise(r => setTimeout(r, 80));
const stored = async (rootId: string) =>
  (
    JSON.parse((await AsyncStorage.getItem(pendingTxStorageKey(rootId))) ?? "[]") as {
      hash: string;
    }[]
  ).map(r => r.hash);

beforeEach(async () => {
  await pendingTxStore.setAccount(null);
  await AsyncStorage.clear();
});

it("an account sees its own sends, and none of another's", async () => {
  await pendingTxStore.setAccount("root-a");
  send("root-a", "0xaaa");
  await settle();
  await pendingTxStore.setAccount("root-b");
  // MUTATION: one list for every account — A's send shows under B.
  expect(pendingTxStore.getState()).toEqual([]);
  send("root-b", "0xbbb");
  await settle();
  await pendingTxStore.setAccount("root-a");
  expect(pendingTxStore.getState().map(r => r.hash)).toEqual(["0xaaa"]);
});

it("a late answer lands with the account that sent it, not the one signed in now", async () => {
  // A sent; the 30 s race gave up; by the time the hash arrives, B is signed in.
  await pendingTxStore.setAccount("root-b");
  send("root-a", "0xlate");
  await settle();
  // MUTATION: the record goes to whoever is signed in — A's send under B.
  expect(pendingTxStore.getState()).toEqual([]);
  expect(await stored("root-b")).toEqual([]);
  expect(await stored("root-a")).toEqual(["0xlate"]);
});

it("a late answer after sign-out is still recorded, never thrown away", async () => {
  // No account signed in: the money left, the record must not be lost.
  send("root-a", "0xafter-logout");
  await settle();
  expect(await stored("root-a")).toEqual(["0xafter-logout"]);
});

it("a write waiting when the account changes lands under the account it was made for", async () => {
  await pendingTxStore.setAccount("root-a");
  send("root-a", "0xaaa");
  // Switch before the 50 ms debounce fires.
  await pendingTxStore.setAccount("root-b");
  // MUTATION: the waiting write reads the current account — A's list under B's key.
  expect(await stored("root-b")).toEqual([]);
  expect(await stored("root-a")).toEqual(["0xaaa"]);
});

it("Forget / Vanish: the list is gone and nothing writes it back", async () => {
  await pendingTxStore.setAccount("root-a");
  send("root-a", "0xaaa");
  await pendingTxStore.forget("root-a");
  // A lookup still in flight during the teardown updates the record...
  pendingTxStore.update("1:0xaaa", "confirmed");
  // ...and a late answer arrives for the forgotten account.
  send("root-a", "0xlate");
  await settle();
  // MUTATION: a waiting or later write recreates the vanished account's list.
  expect(await AsyncStorage.getItem(pendingTxStorageKey("root-a"))).toBeNull();
  expect(pendingTxStore.getState()).toEqual([]);
  // Signing in afresh starts a new list.
  await pendingTxStore.setAccount(null);
  await pendingTxStore.setAccount("root-a");
  send("root-a", "0xnew");
  await settle();
  expect(await stored("root-a")).toEqual(["0xnew"]);
});

it("a send recorded while the list is still being read is kept, and so is the list", async () => {
  await AsyncStorage.setItem(
    pendingTxStorageKey("root-a"),
    JSON.stringify([
      {
        id: "1:0xold",
        hash: "0xold",
        chain: 1,
        status: "pending",
        kind: "send",
        amount: "1",
        tokenSymbol: "ETH",
        recipientAddress: "0x0000000000000000000000000000000000000002",
        explorerUrl: "",
        createdAt: 1,
        updatedAt: 1,
      },
    ]),
  );
  // A slow read, as on a device: the debounced write would land before it.
  const realGetItem = AsyncStorage.getItem;
  const slow = jest.spyOn(AsyncStorage, "getItem").mockImplementation(async key => {
    await new Promise(r => setTimeout(r, 120));
    return realGetItem(key);
  });
  const loading = pendingTxStore.setAccount("root-a");
  send("root-a", "0xnew");
  await loading;
  slow.mockRestore();
  await settle();
  // MUTATION: a write during the load replaces the stored list with [0xnew].
  expect(pendingTxStore.getState().map(r => r.hash)).toEqual(["0xnew", "0xold"]);
  expect(await stored("root-a")).toEqual(["0xnew", "0xold"]);
});

it("the old list shared by every account is removed, not read", async () => {
  await AsyncStorage.setItem(
    "@anchat:pending-txs:v1",
    JSON.stringify([{ id: "1:0xold", hash: "0xold" }]),
  );
  await pendingTxStore.setAccount("root-a");
  expect(pendingTxStore.getState()).toEqual([]);
  await settle();
  expect(await AsyncStorage.getItem("@anchat:pending-txs:v1")).toBeNull();
});

it("forgotten while its list is still being read: nothing comes back", async () => {
  await AsyncStorage.setItem(
    pendingTxStorageKey("root-a"),
    JSON.stringify([{ id: "1:0xold", hash: "0xold", status: "pending", updatedAt: 1 }]),
  );
  const realGetItem = AsyncStorage.getItem;
  const slow = jest.spyOn(AsyncStorage, "getItem").mockImplementation(async key => {
    await new Promise(r => setTimeout(r, 120));
    return realGetItem(key);
  });
  const loading = pendingTxStore.setAccount("root-a");
  await pendingTxStore.forget("root-a"); // a duress teardown right after boot
  await loading;
  slow.mockRestore();
  await settle();
  // MUTATION: the read brought back and saved — the vanished list recreated.
  expect(pendingTxStore.getState()).toEqual([]);
  expect(await AsyncStorage.getItem(pendingTxStorageKey("root-a"))).toBeNull();
});
