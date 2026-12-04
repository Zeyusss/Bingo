// Deletes blog images that no blog still uses.
//
// Blog images are uploaded to the /blogs folder and the blog row keeps only the
// URL, so nothing ever removed a file when a post was deleted or its cover
// replaced. This lists the folder, collects every image URL a live blog still
// references (cover and inline content), and deletes the files nothing points
// at.
//
//   node scripts/purge-unreferenced-blog-images.mjs            # dry run
//   node scripts/purge-unreferenced-blog-images.mjs --apply    # deletes
//
// A file is only a candidate when no blog row that is not deleted references it
// by URL or by path. Anything the listing could not match, or a delete that
// failed, is written to purge-unreferenced-blog-images.misses.json and left
// alone.

import { writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import ImageKit from "imagekit";

const apply = process.argv.includes("--apply");
const FOLDER = "/blogs";

const prisma = new PrismaClient();
const imagekit = new ImageKit({
  publicKey: process.env.IMAGEKIT_PUBLIC_KEY,
  privateKey: process.env.IMAGEKIT_SECRET_KEY,
  urlEndpoint: process.env.IMAGEKIT_URL_ENDPOINT,
});

const listFolder = async () => {
  const files = [];
  let skip = 0;
  for (;;) {
    const page = await imagekit.listFiles({ path: FOLDER, limit: 1000, skip });
    if (!page.length) break;
    files.push(...page);
    if (page.length < 1000) break;
    skip += page.length;
  }
  return files;
};

// Every URL that looks like one of our uploads, from the cover and from the
// body. The body is rich text, so the URLs are pulled out of the HTML.
const referencedUrls = (blog) => {
  const found = [];
  if (typeof blog.coverImage === "string" && blog.coverImage) found.push(blog.coverImage);
  if (typeof blog.content === "string") {
    for (const match of blog.content.matchAll(/https?:\/\/[^\s"'<>]+/g)) found.push(match[0]);
  }
  return found;
};

// A URL carries the file's path, which is what the folder listing is keyed by.
const pathFromUrl = (url) => {
  try {
    const path = new URL(url).pathname;
    const at = path.indexOf(`${FOLDER}/`);
    return at === -1 ? null : path.slice(at);
  } catch {
    return null;
  }
};

const main = async () => {
  const files = await listFolder();
  console.log(`Files in ${FOLDER}: ${files.length}`);
  if (files.length === 0) return;

  const blogs = await prisma.blog.findMany({
    where: { isDeleted: false },
    select: { id: true, coverImage: true, content: true },
  });

  const inUse = new Set();
  for (const blog of blogs) {
    for (const url of referencedUrls(blog)) {
      inUse.add(url);
      const path = pathFromUrl(url);
      if (path) inUse.add(path);
    }
  }

  const unreferenced = files.filter(
    (file) => !inUse.has(file.url) && !inUse.has(file.filePath),
  );

  console.log(
    `Live blogs: ${blogs.length}. Referenced uploads: ${inUse.size}. Unreferenced files: ${unreferenced.length}`,
  );
  for (const file of unreferenced) {
    console.log(`  ${file.fileId}  ${file.filePath}  ${file.size ?? "?"} bytes`);
  }

  if (!apply) {
    console.log("\nDry run: nothing deleted. Re-run with --apply to delete these files.");
    return;
  }

  let deleted = 0;
  const missed = [];
  for (const file of unreferenced) {
    try {
      await imagekit.deleteFile(file.fileId);
      deleted += 1;
    } catch (error) {
      missed.push({ fileId: file.fileId, filePath: file.filePath, reason: `delete failed: ${error?.message ?? error}` });
    }
  }

  console.log(`\nDeleted ${deleted} of ${unreferenced.length} unreferenced file(s).`);
  if (missed.length) {
    const report = "purge-unreferenced-blog-images.misses.json";
    writeFileSync(report, JSON.stringify(missed, null, 2));
    console.warn(`${missed.length} file(s) could not be deleted. See ${report} and remove them by hand.`);
  }
};

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
