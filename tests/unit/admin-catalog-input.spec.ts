// Admin catalog endpoints: category and slider input validation.
jest.mock("@packages/libs/imagekit", () => ({
  imagekit: { upload: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    site_config: { findFirst: jest.fn(), update: jest.fn() },
    sliders: { findFirst: jest.fn(), create: jest.fn() },
    users: { findMany: jest.fn() },
    notifications: { deleteMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  addCategory,
  addSubcategory,
  reorderCategories,
} from "../../apps/admin-service/src/controllers/admin/categories";
import { createSlider } from "../../apps/admin-service/src/controllers/admin/sliders";
import { deleteNotification } from "../../apps/admin-service/src/controllers/admin/notifications";

const db = prisma as any;
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const next = jest.fn();
const config = {
  id: "cfg1",
  categories: ["Pottery", "Jewelry"],
  subCategories: { Pottery: ["Cups"], Jewelry: [] },
};

beforeEach(() => {
  jest.clearAllMocks();
  db.site_config.findFirst.mockResolvedValue(config);
  db.site_config.update.mockResolvedValue(config);
  db.sliders.findFirst.mockResolvedValue(null);
  db.sliders.create.mockResolvedValue({});
  db.users.findMany.mockResolvedValue([{ id: "admin-1" }]);
  db.notifications.deleteMany.mockResolvedValue({ count: 1 });
});

it("addCategory trims and rejects blank, long or non-string names", async () => {
  for (const bad of ["", "   ", "x".repeat(51), { a: 1 }, 5]) {
    const res = makeRes();
    await addCategory({ body: { categoryName: bad } } as any, res, next);
    expect(res.status).toHaveBeenCalledWith(400);
  }
  const res = makeRes();
  await addCategory({ body: { categoryName: "  Wood  " } } as any, res, next);
  expect(db.site_config.update.mock.calls[0][0].data.categories.set).toEqual([
    "Pottery",
    "Jewelry",
    "Wood",
  ]);
});

it("addSubcategory rejects non-string values", async () => {
  const res = makeRes();
  await addSubcategory(
    { body: { categoryName: "Pottery", subcategoryName: { a: 1 } } } as any,
    res,
    next,
  );
  expect(res.status).toHaveBeenCalledWith(400);
});

it("reorderCategories must list every category exactly once", async () => {
  const res = makeRes();
  await reorderCategories(
    { body: { categories: ["Pottery", "Pottery"] } } as any,
    res,
    next,
  );
  expect(res.status).toHaveBeenCalledWith(400);
  const res2 = makeRes();
  await reorderCategories(
    { body: { categories: ["Jewelry", "Pottery"] } } as any,
    res2,
    next,
  );
  expect(res2.status).toHaveBeenCalledWith(200);
});

it("createSlider rejects bad titles, urls and ranges", async () => {
  // A host the storefront can actually render: `sliderImageUrlError` refuses the rest, and
  // this fixture used to say "https://img/x.webp", which the rule rejects.
  const base = { title: "Sale", imageUrl: "https://ik.imagekit.io/x.webp" };
  const bad = [
    { ...base, title: "" },
    { ...base, title: "x".repeat(151) },
    { ...base, linkUrl: "javascript:alert(1)" },
    { ...base, buttonUrl: "ftp://x" },
    { ...base, overlayOpacity: 5 },
    { ...base, autoplaySpeed: 10 },
    { ...base, isActive: "yes" },
  ];
  for (const body of bad) {
    await createSlider({ body } as any, makeRes(), next);
  }
  expect(db.sliders.create.mock.calls.length).toBe(0);
  await createSlider({ body: base } as any, makeRes(), next);
  expect(db.sliders.create.mock.calls.length).toBe(1);
});

it("createSlider refuses an image URL on a host the storefront cannot render", async () => {
  const before = db.sliders.create.mock.calls.length;
  await createSlider(
    { body: { title: "Sale", imageUrl: "https://img/x.webp" } } as any,
    makeRes(),
    next,
  );
  expect(db.sliders.create.mock.calls.length).toBe(before);
});

it("deleteNotification only touches the reader's own notification", async () => {
  await deleteNotification(
    { user: { id: "admin-1" }, params: { notificationId: "64b7f0f0f0f0f0f0f0f0f0f0" } } as any,
    makeRes(),
    next,
  );
  expect(db.notifications.deleteMany.mock.calls[0][0].where.receiverId).toEqual("admin-1");
});
