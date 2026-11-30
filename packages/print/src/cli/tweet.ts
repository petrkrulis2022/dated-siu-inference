import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ClassCostsFile } from "../compute/class-costs.js";
import { composeTweetText, weightedTweetLength } from "../social/tweet-text.js";
import { postTweet, type TwitterCredentials } from "../social/twitter.js";
import { classCostsPathFor } from "./class-costs-file.js";
import { loadPrint, printsDir } from "./load-inputs.js";

/**
 * Tweets one print, written for developers (social/tweet-text.ts):
 *
 *   node dist/cli/tweet.js <print_id>            posts it (needs X_API_KEY, X_API_KEY_SECRET, X_ACCESS_TOKEN, X_ACCESS_TOKEN_SECRET)
 *   node dist/cli/tweet.js <print_id> --dry-run  prints exactly what would be posted, and its length as X counts it; posts nothing, needs no keys
 *
 * The finding line comes from the print's own class-cost file; without one the tweet goes out without it. "today" is said only when the post
 * happens on the print's own UTC date.
 */

function credentialsFromEnv(): TwitterCredentials {
  const apiKey = process.env.X_API_KEY;
  const apiKeySecret = process.env.X_API_KEY_SECRET;
  const accessToken = process.env.X_ACCESS_TOKEN;
  const accessTokenSecret = process.env.X_ACCESS_TOKEN_SECRET;
  if (!apiKey || !apiKeySecret || !accessToken || !accessTokenSecret) {
    throw new Error(
      "Missing X/Twitter credentials — set X_API_KEY, X_API_KEY_SECRET, X_ACCESS_TOKEN, X_ACCESS_TOKEN_SECRET.",
    );
  }
  return { apiKey, apiKeySecret, accessToken, accessTokenSecret };
}

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const target = args.find((a) => !a.startsWith("--"));
if (!target) {
  console.error("Usage: tweet <print-id> [--dry-run]");
  process.exit(1);
}

const print = await loadPrint(join(printsDir(), `${target}.json`));
const classCosts = await readFile(classCostsPathFor(target), "utf-8")
  .then((text) => JSON.parse(text) as ClassCostsFile)
  .catch(() => undefined);
if (classCosts === undefined)
  console.log(`No class-cost file for ${target}: the tweet goes without the finding line.`);
const postedOn = new Date().toISOString().slice(0, 10);
const text = composeTweetText(print, { classCosts, postedOn });

if (dryRun) {
  console.log(
    `Dry run, nothing posted (${weightedTweetLength(text)} of 280 characters as X counts them):\n${text}`,
  );
  process.exit(0);
}

console.log("Posting:\n" + text);
const credentials = credentialsFromEnv();
const posted = await postTweet(text, credentials);
console.log(`Posted: ${posted.url}`);
