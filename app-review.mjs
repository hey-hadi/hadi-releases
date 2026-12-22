// Sends a build already on App Store Connect to App Review, with no new build: back into the
// submission Apple turned down when there is one (its messages and the reply stay together), else in a
// submission of its own (an empty draft, or a new one). Used by mobile.yml's `submit_build`.
//
// It only looks unless SEND=true. It stops, having sent nothing, unless the version is there and the
// build is processed. This repo's logs are public: only states and build numbers are printed.
//
//   ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8   the App Store Connect API key
//   BUNDLE_ID, VERSION, BUILD, SEND
//   NOTES                                   added to the reviewer's notes, once (never printed)

import { sign } from "node:crypto";

const { ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8, BUNDLE_ID, VERSION, BUILD } = process.env;
const SEND = process.env.SEND === "true";
if (!/^\d+$/.test(BUILD ?? "") || !/^\d+(\.\d+){1,2}$/.test(VERSION ?? "")) throw new Error("a build number and a version are needed");

const b64 = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
function token() {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "ES256", kid: ASC_KEY_ID, typ: "JWT" })}.${b64({ iss: ASC_ISSUER_ID, iat: now, exp: now + 600, aud: "appstoreconnect-v1" })}`;
  return `${body}.${sign("sha256", Buffer.from(body), { key: ASC_KEY_P8, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

async function api(method, path, data) {
  const res = await fetch(`https://api.appstoreconnect.apple.com/v1/${path}`, {
    method,
    headers: { authorization: `Bearer ${token()}`, "content-type": "application/json" },
    ...(data ? { body: JSON.stringify({ data }) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  const body = text ? JSON.parse(text) : {};
  if (!res.ok) throw new Error(`${method} ${path.split("?")[0].replace(/[0-9a-f-]{20,}|\d{6,}/g, "…")}: HTTP ${res.status} ${(body.errors ?? []).map((e) => `${e.code}: ${e.detail ?? e.title}`).join(" | ")}`);
  return body;
}
const q = (o) => new URLSearchParams(o).toString();

const app = (await api("GET", `apps?${q({ "filter[bundleId]": BUNDLE_ID })}`)).data.find((a) => a.attributes.bundleId === BUNDLE_ID);
if (!app) throw new Error("the app isn't there for this key");

const versions = await api("GET", `apps/${app.id}/appStoreVersions?${q({ "filter[platform]": "IOS", "filter[versionString]": VERSION, include: "build" })}`);
const version = versions.data[0];
if (!version) throw new Error(`no version ${VERSION}`);
const attachedId = version.relationships?.build?.data?.id;
const attached = versions.included?.find((i) => i.type === "builds" && i.id === attachedId)?.attributes.version;
console.log(`version ${VERSION}: ${version.attributes.appVersionState ?? version.attributes.appStoreState}, build on it: ${attached ?? "none"}`);

const build = (await api("GET", `builds?${q({ "filter[app]": app.id, "filter[version]": BUILD, "filter[preReleaseVersion.version]": VERSION })}`)).data[0];
console.log(`build ${BUILD}: ${build ? build.attributes.processingState : "not there yet"}`);

const submissions = (
  await api("GET", `reviewSubmissions?${q({ "filter[app]": app.id, "filter[platform]": "IOS", "filter[state]": "READY_FOR_REVIEW,WAITING_FOR_REVIEW,IN_REVIEW,UNRESOLVED_ISSUES" })}`)
).data;
const holding = [];
let draft = null;
for (const s of submissions) {
  const { data: items } = await api("GET", `reviewSubmissions/${s.id}/items?${q({ include: "appStoreVersion" })}`);
  const mine = items.find((i) => i.relationships?.appStoreVersion?.data?.id === version.id);
  console.log(`submission ${s.attributes.state}: ${items.length} item(s)${mine ? `, this version among them (${mine.attributes.state})` : ""}`);
  if (mine) holding.push({ submission: s, item: mine });
  else if (!items.length && s.attributes.state === "READY_FOR_REVIEW") draft ??= s;
}

const detail = (await api("GET", `appStoreVersions/${version.id}/appStoreReviewDetail`).catch(() => null))?.data;
const review = detail?.attributes;
const kept = (review?.notes ?? "").trim();
const extra = (process.env.NOTES ?? "").trim();
const notes = extra && !kept.includes(extra) ? `${kept}${kept ? "\n\n" : ""}${extra}` : kept;
console.log(`review notes: ${kept.length} characters, ${notes.length} once added to`);
console.log(`review notes mention the agree screen: ${/agree and continue/i.test(review?.notes ?? "") ? "yes" : "no"}; demo account given: ${review?.demoAccountName ? "yes" : "no"}`);

if (holding.some((h) => /WAITING_FOR_REVIEW|IN_REVIEW/.test(h.submission.attributes.state))) {
  console.log("Already with App Review: nothing to send.");
  process.exit(0);
}
const open = holding[0];
const problems = [
  ...(build?.attributes.processingState === "VALID" ? [] : [`build ${BUILD} isn't processed`]),
  ...(holding.length > 1 ? [`${holding.length} submissions hold this version`] : []),
  ...(notes.length > 4000 ? ["the notes are over Apple's 4000 characters"] : []),
  ...(notes !== kept && !detail ? ["there are no review details to add the notes to"] : []),
];
console.log(problems.length ? `Can't be sent: ${problems.join("; ")}` : `Ready to send (${open ? `the submission it's in, ${open.submission.attributes.state}` : draft ? "an empty draft" : "a new submission"}).`);
if (!SEND) process.exit(0);
if (problems.length) process.exit(1);

if (attached !== BUILD) {
  await api("PATCH", `appStoreVersions/${version.id}/relationships/build`, { type: "builds", id: build.id });
  console.log(`build ${BUILD} put on ${VERSION}`);
}
if (notes !== kept) {
  await api("PATCH", `appStoreReviewDetails/${detail.id}`, { type: "appStoreReviewDetails", id: detail.id, attributes: { notes } });
  console.log("review notes added to");
}
let submission = open?.submission ?? draft;
if (!submission) {
  submission = (
    await api("POST", "reviewSubmissions", { type: "reviewSubmissions", attributes: { platform: "IOS" }, relationships: { app: { data: { type: "apps", id: app.id } } } })
  ).data;
}
if (!open) {
  await api("POST", "reviewSubmissionItems", {
    type: "reviewSubmissionItems",
    relationships: {
      reviewSubmission: { data: { type: "reviewSubmissions", id: submission.id } },
      appStoreVersion: { data: { type: "appStoreVersions", id: version.id } },
    },
  });
  console.log(`version ${VERSION} added to the submission`);
} else if (submission.attributes.state === "UNRESOLVED_ISSUES" && open.item.attributes.state !== "READY_FOR_REVIEW") {
  await api("PATCH", `reviewSubmissionItems/${open.item.id}`, { type: "reviewSubmissionItems", id: open.item.id, attributes: { resolved: true } });
}
await api("PATCH", `reviewSubmissions/${submission.id}`, { type: "reviewSubmissions", id: submission.id, attributes: { submitted: true } });

const after = (await api("GET", `reviewSubmissions/${submission.id}`)).data.attributes.state;
const now = (await api("GET", `appStoreVersions/${version.id}?${q({ include: "build" })}`));
console.log(`submission now: ${after}; version now: ${now.data.attributes.appVersionState ?? now.data.attributes.appStoreState}, build ${now.included?.find((i) => i.type === "builds")?.attributes.version}`);
if (!/WAITING_FOR_REVIEW|IN_REVIEW/.test(after)) process.exit(1);
