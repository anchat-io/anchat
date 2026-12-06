/**
 * push-fcm-lib — the judgement behind scripts/push-fcm.mjs: the FCM credential
 * a namespace's gateway uses to reach this app's Google Play phones is the
 * operator's service account for it, and belongs to the Firebase project of
 * the build it serves (named on the command line, `--firebase-project`).
 *
 * The script gathers, this decides, so the decision is tested without
 * a vault or a gateway (tests/specs/push-fcm.test.ts). Nothing here returns
 * a problem that holds the private key: problems name a field, never its value.
 */

/** The environment name of the service account key file, whole. */
const SECRET_NAME = "FCM_SERVICE_ACCOUNT_JSON";

/**
 * A Firebase project id (Google's rule: 6 to 30 lower-case letters, digits and
 * hyphens, starting with a letter, not ending with a hyphen). The project is
 * the one the Play build is registered in — its google-services file's
 * `project_id`. A registration token belongs to the project of the app that
 * drew it: a credential of another project is refused by Google for every token
 * (SENDER_ID_MISMATCH), and no push arrives. One project per variant keeps a
 * development key from ever sending to a production phone.
 */
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/**
 * The fields of a service account key file the gateway uses (Orama
 * `pkg/push/providers/fcm` Config). Only these are sent: the file's other
 * fields (token_uri, client_id, …) are ignored by the gateway and are nothing
 * it needs to hold.
 */
const SENT_FIELDS = ["type", "project_id", "private_key_id", "private_key", "client_email"];

/** The account made for this and nothing else (IAM role: Firebase Cloud Messaging API Admin). */
const SERVICE_ACCOUNT_NAME = "orama-push";

/**
 * The credential to PUT, from the process's environment, for the Firebase
 * project `projectId`, or why it is refused. `{ problems, body }`: `body` only when
 * there are no problems.
 */
function fcmCredential(env, projectId) {
  if (typeof projectId !== "string" || !PROJECT_ID.test(projectId)) {
    return {
      problems: ["--firebase-project <id> is required: the Play build's Firebase project id"],
      body: null,
    };
  }
  const want = { projectId };
  const raw = env[SECRET_NAME];
  if (typeof raw !== "string" || raw.trim() === "") {
    return { problems: [`${SECRET_NAME} is missing or empty`], body: null };
  }
  let file;
  try {
    file = JSON.parse(raw);
  } catch {
    // The parser's message can quote the text around the fault: never passed on.
    return { problems: [`${SECRET_NAME} is not JSON (paste the whole key file)`], body: null };
  }
  if (file === null || typeof file !== "object" || Array.isArray(file)) {
    return { problems: [`${SECRET_NAME} is not a JSON object`], body: null };
  }
  const problems = [];
  const body = {};
  for (const field of SENT_FIELDS) {
    const value = file[field];
    if (typeof value !== "string" || value.trim() === "") {
      problems.push(`${field} is missing or empty in the key file`);
      continue;
    }
    body[field] = value;
  }
  if (problems.length > 0) return { problems, body: null };

  if (body.type !== "service_account") {
    problems.push("type is not service_account: this is not a service account key file");
  }
  if (body.project_id !== want.projectId) {
    problems.push(`project_id is ${body.project_id}, the build is in ${want.projectId}`);
  }
  const wantEmail = `${SERVICE_ACCOUNT_NAME}@${want.projectId}.iam.gserviceaccount.com`;
  if (body.client_email !== wantEmail) {
    // Firebase's own admin account can do everything in the project; the push
    // key is the account that can only send.
    problems.push(`client_email is ${body.client_email}, not ${wantEmail}`);
  }
  if (!body.private_key.includes("-----BEGIN PRIVATE KEY-----")) {
    problems.push("private_key is not a PEM private key");
  }
  return problems.length > 0 ? { problems, body: null } : { problems, body };
}

/**
 * What the gateway answers to a GET of the credential (its redacted view: the
 * identifiers Firebase shows in its console, and whether a key is held),
 * against what was sent. The problems, none when it holds exactly that.
 */
function storedProblems(answer, body) {
  const r = (answer && answer.redacted) || {};
  const problems = [];
  for (const field of ["project_id", "client_email", "private_key_id"]) {
    if (r[field] !== body[field]) {
      problems.push(`the gateway holds ${field} ${String(r[field])}, sent ${body[field]}`);
    }
  }
  if (r.has_private_key !== true) problems.push("the gateway holds no private key");
  return problems;
}

module.exports = { SECRET_NAME, SENT_FIELDS, PROJECT_ID, fcmCredential, storedProblems };
