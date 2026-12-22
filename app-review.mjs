// Puts a build already on App Store Connect back into the review Apple turned down, in the same
// submission (its messages and the reply stay together), with no new build. `fastlane deliver` can't:
// it starts a new submission. Used by mobile.yml's `submit_build`.
//
// It only looks unless SEND=true. It stops, having sent nothing, unless the version is there, the
// build is processed, and exactly one turned-down submission holds that version. This repo's logs are
// public: only states and build numbers are printed.
//
//   ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8   the App Store Connect API key
//   BUNDLE_ID, VERSION, BUILD, SEND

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
for (const s of submissions) {
  const { data: items } = await api("GET", `reviewSubmissions/${s.id}/items?${q({ include: "appStoreVersion" })}`);
  const mine = items.find((i) => i.relationships?.appStoreVersion?.data?.id === version.id);
  console.log(`submission ${s.attributes.state}: ${items.length} item(s)${mine ? `, this version among them (${mine.attributes.state})` : ""}`);
  if (mine) holding.push({ submission: s, item: mine, items });
}

const review = (await api("GET", `appStoreVersions/${version.id}/appStoreReviewDetail`).catch(() => null))?.data?.attributes;
console.log(`review notes mention the agree screen: ${/agree and continue/i.test(review?.notes ?? "") ? "yes" : "no"}; demo account given: ${review?.demoAccountName ? "yes" : "no"}`);

if (holding.some((h) => /WAITING_FOR_REVIEW|IN_REVIEW/.test(h.submission.attributes.state))) {
  console.log("Already with App Review: nothing to send.");
  process.exit(0);
}
const down = holding.filter((h) => h.submission.attributes.state === "UNRESOLVED_ISSUES");
const problems = [
  ...(build?.attributes.processingState === "VALID" ? [] : [`build ${BUILD} isn't processed`]),
  ...(down.length === 1 ? [] : [`${down.length} turned-down submissions hold this version`]),
];
console.log(problems.length ? `Can't be sent: ${problems.join("; ")}` : "Ready to send.");
if (!SEND) process.exit(0);
if (problems.length) process.exit(1);

const { submission, item } = down[0];
if (attached !== BUILD) {
  await api("PATCH", `appStoreVersions/${version.id}/relationships/build`, { type: "builds", id: build.id });
  console.log(`build ${BUILD} put on ${VERSION}`);
}
if (item.attributes.state !== "READY_FOR_REVIEW") {
  await api("PATCH", `reviewSubmissionItems/${item.id}`, { type: "reviewSubmissionItems", id: item.id, attributes: { resolved: true } });
}
await api("PATCH", `reviewSubmissions/${submission.id}`, { type: "reviewSubmissions", id: submission.id, attributes: { submitted: true } });

const after = (await api("GET", `reviewSubmissions/${submission.id}`)).data.attributes.state;
const now = (await api("GET", `appStoreVersions/${version.id}?${q({ include: "build" })}`));
console.log(`submission now: ${after}; version now: ${now.data.attributes.appVersionState ?? now.data.attributes.appStoreState}, build ${now.included?.find((i) => i.type === "builds")?.attributes.version}`);
if (!/WAITING_FOR_REVIEW|IN_REVIEW/.test(after)) process.exit(1);
