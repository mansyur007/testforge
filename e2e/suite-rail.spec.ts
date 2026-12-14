import { PrismaClient } from "@prisma/client";
import { test, expect, type Page } from "@playwright/test";
import { E2E } from "./global-setup";

// Hide/show for the desktop suite rail, and the name tooltips on suites and
// cases.
const TC = (process.env.TF_PROJECT ?? "e2e").toUpperCase();
const db = new PrismaClient();

const SUITE_NAME =
  "Checkout and payment flows for returning customers with saved cards";
const CASE_TITLE =
  "Returning customer pays with a saved card after changing the shipping address at the last step";

/** Own project with one long-named suite and case: the shared e2e project's
 *  suites are created and removed by other specs, so it can't be relied on. */
async function seedProject() {
  const admin = await db.user.findUniqueOrThrow({
    where: { email: E2E.email },
    select: { id: true },
  });
  const slug = `tip-${Date.now()}`;
  const project = await db.project.create({
    data: {
      name: `Tooltip ${slug}`,
      slug,
      createdById: admin.id,
      members: { create: { userId: admin.id, role: "OWNER" } },
    },
    select: { id: true },
  });
  const suite = await db.testSuite.create({
    data: { projectId: project.id, name: SUITE_NAME, order: 0 },
    select: { id: true },
  });
  await db.testCase.create({
    data: {
      projectId: project.id,
      suiteId: suite.id,
      seq: 1,
      title: CASE_TITLE,
    },
    select: { id: true },
  });
  return { slug, projectId: project.id, suiteId: suite.id };
}

test.afterAll(async () => {
  await db.$disconnect();
});

async function login(page: Page) {
  await page.goto("/login");
  await page.fill('input[name="email"]', E2E.email);
  await page.fill('input[name="password"]', E2E.password);
  await page.click('button[type="submit"]');
  await page.waitForURL("**/dashboard");
}

test(`TC-${TC}-149 Suite rail: hide widens the case list, show brings it back, choice persists`, async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page);
  await page.goto(`/projects/${E2E.projectSlug}`, { waitUntil: "networkidle" });

  const rail = page.locator('[data-testid="suite-rail"]');
  const hide = page.locator('[data-testid="suite-rail-hide"]');
  const show = page.locator('[data-testid="suite-rail-show"]');
  const list = page.locator("main aside + div").first();

  await expect(rail).toBeVisible();
  await expect(show).toHaveCount(0);
  const narrow = (await list.boundingBox())!.width;

  await hide.click();
  await expect(rail).toBeHidden();
  await expect(show).toBeVisible();
  // The rail (256px) and the row gap are given back to the list.
  expect((await list.boundingBox())!.width).toBeGreaterThan(narrow + 250);

  // A layout preference, so it survives a reload.
  await page.reload({ waitUntil: "networkidle" });
  await expect(rail).toBeHidden();
  await expect(show).toBeVisible();

  await show.click();
  await expect(rail).toBeVisible();
  await expect(show).toHaveCount(0);

  await page.reload({ waitUntil: "networkidle" });
  await expect(rail).toBeVisible();
});

test(`TC-${TC}-150 Tooltip: hovering a suite or a case shows its full name`, async ({
  page,
}) => {
  const ctx = await seedProject();
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await login(page);
    await page.goto(`/projects/${ctx.slug}`, { waitUntil: "networkidle" });

    const tip = page.locator('[data-testid="tooltip"]');

    // The sidebar truncates this name; the tooltip carries it in full.
    await page.getByTestId(`suite-link-${ctx.suiteId}`).hover();
    await expect(tip).toHaveText(SUITE_NAME);
    await expect(tip).toHaveAttribute("data-shown", "true");

    await page.mouse.move(0, 0);
    await expect(tip).toHaveCount(0);

    await page.getByRole("link", { name: CASE_TITLE }).hover();
    await expect(tip).toHaveText(CASE_TITLE);

    await page.keyboard.press("Escape");
    await expect(tip).toHaveCount(0);

    // Folder cards in the grid get the same tooltip.
    await page.getByTestId(`suite-folder-card-${ctx.suiteId}`).hover();
    await expect(tip).toHaveText(SUITE_NAME);
  } finally {
    await db.project.delete({ where: { id: ctx.projectId } }).catch(() => {});
  }
});
