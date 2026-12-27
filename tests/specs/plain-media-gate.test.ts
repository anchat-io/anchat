/**
 * Nothing shows or writes media except through the gate.
 *
 * `plainMedia.ts` is the one place a plaintext copy of a picture, memo or document
 * is made; `writeSealedMedia*` the one way a decrypted file is written at rest.
 * This spec reads the SOURCE and fails on a consumer or a writer that goes around
 * them — the next screen that is handed a media path and draws it with a bare
 * image, a player or the share sheet. Each frozen list can only shrink: a file
 * that joins one is a decision a reviewer has to make, with its reason written
 * beside it.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(__dirname, "..", "..", "src");

function sources(dir = SRC): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

const files = sources().map(path => ({
  path: relative(SRC, path).replaceAll("\\", "/"),
  text: readFileSync(path, "utf8"),
}));
const where = (test: (text: string, path: string) => boolean) =>
  files
    .filter(f => test(f.text, f.path))
    .map(f => f.path)
    .sort();

describe("images: a bare <Image> with a uri source shows no media path", () => {
  // Every file below draws a picture that is NOT a decrypted media file: one the
  // user just picked from the library (it is theirs and not yet sent), a wallet
  // token's remote icon, an NFT's remote image. A media path goes through
  // SealedImage (decrypts for as long as it is mounted).
  const NOT_MEDIA = [
    "features/auth/components/AvatarForm.tsx", // the avatar the user is choosing
    "features/chats/components/CreateGroupModal/CreateGroupModal.tsx", // the group picture being chosen
    "features/wallet/components/NFTManagementSheet.tsx", // remote NFT image
    "features/wallet/components/SendNFTSheet.tsx",
    "features/wallet/components/SendSheet.tsx", // remote token icons
    "features/wallet/components/TokenListRow.tsx",
    "features/wallet/components/TokenManagementSheet.tsx",
    "features/wallet/screens/ChainDetailScreen.tsx",
    "features/wallet/screens/NFTDetailScreen.tsx",
    "features/wallet/screens/TokenDetailScreen.tsx",
    "ui/NftAvatarPicker/NftAvatarPicker.tsx", // the person's own NFTs' remote images
    "ui/ChatInput/ImagePreview.tsx", // a pick, before it is sent
    "ui/ChatInput/MultiAttachmentPreview.tsx",
    // A screenshot being reported: drawn from its stripped bytes in
    // memory (a data: URI), never from a file; nothing of it is stored.
    "features/reports/screens/ReportScreen.tsx",
    // SealedImage, the gate's own image, is not here: its source is the gate's
    // decrypted copy keyed by the sealed path (`sealedImageKeys`).
  ];

  it("is in exactly the files that show something else", () => {
    const bare = where(
      text =>
        /<Image\b[^>]*?source=\{\{\s*uri/s.test(text) &&
        /from "(expo-image|react-native)"/.test(text),
    );
    // MUTATION: a screen draws a media path with a bare Image — it is new in this list.
    expect(bare).toEqual(NOT_MEDIA.sort());
  });

  it("every consumer of a media path draws it with SealedImage", () => {
    const sealed = where(text => /<SealedImage\b/.test(text));
    expect(sealed).toEqual(
      [
        "features/profile/components/FriendSharedTabs.tsx",
        "ui/AttachmentBubble/AttachmentBubble.tsx",
        "ui/AttachmentGrid/AttachmentGrid.tsx",
        "ui/AvatarViewer/AvatarViewer.tsx",
        "ui/DocumentBubble/DocumentBubble.tsx",
        "ui/LinkPreviewCard/LinkPreviewCard.tsx",
        "ui/MediaViewer/MediaViewer.tsx",
        "ui/UserAvatar/UserAvatar.tsx",
      ].sort(),
    );
  });
});

describe("players, the share sheet, the gallery and the previewer are given the gate's file", () => {
  const argOf = (text: string, call: string): string[] =>
    [
      ...text.matchAll(new RegExp(`${call.replace(/[.()]/g, "\\$&")}\\(\\s*([A-Za-z_.]+)`, "g")),
    ].map(m => m[1]);

  it("useVideoPlayer / useAudioPlayer take the hook's result — and only these files make a player of a media path", () => {
    const calls = files.flatMap(f =>
      ["useVideoPlayer", "useAudioPlayer"].flatMap(call =>
        argOf(f.text, call).map(arg => `${f.path} ${call}(${arg})`),
      ),
    );
    expect(calls.sort()).toEqual(
      [
        "features/chats/hooks/useMemoAudioPlayer.ts useAudioPlayer(playableUri)",
        "ui/AttachmentBubble/AttachmentVideoPlayer.ts useVideoPlayer(uri)",
        "ui/VoiceMemoPreview/VoiceMemoPreview.tsx useAudioPlayer(playable)",
      ].sort(),
    );
    // And each of those names the hook's result.
    for (const path of [
      "features/chats/hooks/useMemoAudioPlayer.ts",
      "ui/AttachmentBubble/AttachmentVideoPlayer.ts",
      "ui/VoiceMemoPreview/VoiceMemoPreview.tsx",
    ]) {
      // Either the hook's uri, or its state read down to the uri only when ready
      // (the preview tells opening, locked and refused apart).
      expect(files.find(f => f.path === path)?.text).toMatch(
        /(playable|playableUri) = usePlainMedia\(|plain = usePlainMediaState\([^)]*\);\s*const playable = plain\.kind === "ready" \? plain\.uri : null;/,
      );
    }
    // The video's player is built in a child keyed by the hook's result, and only from it
    // (one player per decrypted file).
    expect(
      files.find(f => f.path === "ui/AttachmentBubble/AttachmentVideoPlayer.ts")?.text,
    ).toMatch(/key: playable,\s*uri: playable,/);
  });

  it("the share sheet is handed a hand-off copy, never a media path", () => {
    const shared = files.flatMap(f =>
      argOf(f.text, "Sharing.shareAsync").map(arg => `${f.path} ${arg}`),
    );
    expect(shared.sort()).toEqual(
      [
        "ui/AttachmentBubble/AttachmentBubble.tsx copy.uri",
        "ui/AttachmentFile/openDocument.ts copy.uri",
        "ui/AttachmentFile/openDocument.ts copy.uri",
        "ui/MediaViewer/MediaViewer.tsx copy.uri",
        "ui/MessageContextMenu/MessageContextMenu.tsx copy.uri",
      ].sort(),
    );
    // `copy` is what copyWithFriendlyFilename returned, in each of them — that
    // share's own copy, which it discards.
    for (const path of [
      "ui/AttachmentBubble/AttachmentBubble.tsx",
      "ui/MediaViewer/MediaViewer.tsx",
      "ui/MessageContextMenu/MessageContextMenu.tsx",
    ]) {
      expect(files.find(f => f.path === path)?.text).toMatch(
        /copy = await copyWithFriendlyFilename\(/,
      );
    }
  });

  it("the gallery, the previewer and an Android viewer read a copy too", () => {
    const text = (path: string) => files.find(f => f.path === path)?.text ?? "";
    expect(argOf(text("shared/saveToPhotos.ts"), "saveToLibraryAsync")).toEqual(["copy.uri"]);
    expect(text("shared/saveToPhotos.ts")).toMatch(/copy = await copyWithFriendlyFilename\(/);
    expect(argOf(text("ui/AttachmentFile/openDocument.ts"), "previewDocument")).toEqual([
      "copy.uri",
    ]);
    expect(
      argOf(text("ui/AttachmentFile/openDocument.ts"), "FileSystem.getContentUriAsync"),
    ).toEqual(["copy.uri"]);
    expect(text("ui/AttachmentFile/openDocument.ts")).toMatch(
      /copy = await copyWithOriginalName\(/,
    );
  });
});

describe("files are written decrypted only through the gate", () => {
  // The only files that touch file contents, and why none of them writes a
  // decrypted media file in the clear.
  const FILE_IO = [
    // The gate.
    "shared/plainMedia.ts",
    // Reads the first 16 bytes of the database to tell a plain file from a wrong key.
    "infrastructure/db/LocalDb.ts",
    // The same, for the phone store's database.
    "infrastructure/phoneStore/phoneStoreEngine.ts",
    // Ciphertext for upload (outgoing/*.bin, the avatar's envelope), the picked
    // photo it reads, the public group image (public by design) and the fetched
    // blob (still the sender's ciphertext). The sender's own copy goes through
    // writeSealedMedia. (The login picker's avatar copies, sealed under their
    // root's key, are written by the gate: `writeSealedMediaAtomic`.)
    "data/attachments/AttachmentManager.ts",
    // The sender's own copies owed while the vault was closed: copies the source the copy will
    // be sealed from into the account's `owed/` directory, and reads and writes each one's JSON
    // record; the copy itself is sealed through the gate (`sealMediaFile`).
    "data/attachments/owedOwnCopies.ts",
    // The relayed download (it took the read from storageTransfer.ts):
    // reads back the JSON a refused download left in its file (the gateway's
    // words, at most 64 KiB), writes and reads the object's size beside its parts
    // (`total`, a number), and moves a fetched range into its part file. Every
    // byte it moves is the sender's CIPHERTEXT; the core opens the joined stream
    // and the gate seals what it opened (`adoptSealedFile`).
    "data/attachments/relayedDownload.ts",
    // Moves or copies a file another app shared into the account's
    // `outgoing/<account>/share/` staging area: the person's own file,
    // as plain as the photo a picker hands over, held only until the composer
    // seals it for upload, and swept when it is not taken. It never writes a
    // decrypted copy of anything this app received.
    "features/share/shareFileOps.ts",
  ];

  it("no other file reads or writes file contents or moves one", () => {
    const io = where(text =>
      /\b(writeAsStringAsync|readAsStringAsync|copyAsync|moveAsync)\(/.test(text),
    );
    // MUTATION: a writer that puts decrypted bytes on disk itself.
    expect(io).toEqual(FILE_IO.sort());
  });

  it("every writer of a decrypted peer file seals it", () => {
    // From memory, small (writeSealedMedia*), or file to file through the gate
    // (sealMediaFile, adoptSealedFile — which downloadAttachmentInto runs).
    const SEALS =
      /(writeSealedMedia(Base64|Atomic)?|sealMediaFile|adoptSealedFile|downloadAttachmentInto)\(/;
    for (const path of [
      "services/AttachmentService.ts", // every downloaded attachment: adoptSealedFile
      "shared/avatarCache.ts", // writeSealedMediaBase64
      "features/chats/hooks/useMemoAudioPlayer.ts", // downloadAttachmentInto
      "ui/AttachmentBubble/AttachmentBubble.tsx", // the video thumbnail
      "ui/DocumentBubble/DocumentBubble.tsx", // the rendered first page
      "data/attachments/AttachmentManager.ts", // the sender's own copy: sealMediaFile
      "shared/pickerAvatar.ts", // the login picker's copy, sealed under its root's key
    ]) {
      expect(files.find(f => f.path === path)?.text).toMatch(SEALS);
    }
    // A cached attachment is written by the writer it is handed, and by no other.
    expect(files.find(f => f.path === "shared/attachmentCache.ts")?.text).toMatch(
      /await writeSealed\(localPath\)/,
    );
  });

  it("mediaPaths names no directory for plaintext any more", () => {
    const text = files.find(f => f.path === "shared/mediaPaths.ts")?.text ?? "";
    expect(text).not.toMatch(/export function (shareDir|previewCopyDir|previewCopyPath)\b/);
  });
});
