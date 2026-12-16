import fs from "node:fs";
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { E2E } from "./global-setup";

// F-22 Importers: TestRail XML, Qase JSON, TestLink XML — each preview-then-commit
// through its own tab, creating suites by path and cases underneath.
const TC = (process.env.TF_PROJECT ?? "e2e").toUpperCase();

function fixture(name: string) {
  return fs.readFileSync(path.join(__dirname, "fixtures/import", name), "utf8");
}

async function login(page: Page) {
  await page.goto("/login");
  await page.fill('input[name="email"]', E2E.email);
  await page.fill('input[name="password"]', E2E.password);
  await page.click('button[type="submit"]');
  await page.waitForURL("**/dashboard");
}

async function uploadFixture(page: Page, tool: string, filename: string) {
  await page.goto(`/projects/${E2E.projectSlug}/import?tab=${tool}`);
  const buffer = fixture(filename);
  await page.setInputFiles(`[data-testid="import-file-${tool}"]`, {
    name: filename,
    mimeType: filename.endsWith(".json") ? "application/json" : "application/xml",
    buffer: Buffer.from(buffer),
  });
}

test(`TC-${TC}-31 TestRail import: nested sections, priority/type mapping, warnings`, async ({
  page,
}) => {
  await login(page);
  await uploadFixture(page, "testrail", "testrail.xml");
  await page.click('[data-testid="import-preview-testrail"]');

  const result = page.locator('[data-testid="import-preview-result-testrail"]');
  await expect(result).toContainText("3");
  await expect(result).toContainText("unknown priority");
  await expect(result).toContainText("unknown type");

  await page.click('[data-testid="import-commit-testrail"]');
  await expect(page.locator('[data-testid="import-message-testrail"]')).toContainText(
    "3 test cases imported"
  );
  await expect(page.locator('[data-testid="import-message-testrail"]')).toContainText(
    "4 suites created"
  );

  const res = await page.request.get(
    `/api/v1/projects/${E2E.projectSlug}/cases?q=Valid login redirects to dashboard`
  );
  const body = await res.json();
  expect(body.data.some((c: { title: string }) => c.title === "Valid login redirects to dashboard")).toBe(
    true
  );
});

test(`TC-${TC}-32 Qase import: JSON suites/cases, severity fallback priority`, async ({
  page,
}) => {
  await login(page);
  await uploadFixture(page, "qase", "qase.json");
  await page.click('[data-testid="import-preview-qase"]');

  const result = page.locator('[data-testid="import-preview-result-qase"]');
  await expect(result).toContainText("3");

  await page.click('[data-testid="import-commit-qase"]');
  await expect(page.locator('[data-testid="import-message-qase"]')).toContainText(
    "3 test cases imported"
  );

  const res = await page.request.get(
    `/api/v1/projects/${E2E.projectSlug}/cases?q=Locked out after 5 failed attempts`
  );
  const body = await res.json();
  expect(body.data.length).toBeGreaterThan(0);
});

test(`TC-${TC}-32b Qase import: nested UI export keeps every Qase property`, async ({ page }) => {
  await login(page);
  await uploadFixture(page, "qase", "qase-nested.json");
  await page.click('[data-testid="import-preview-qase"]');

  const result = page.locator('[data-testid="import-preview-result-qase"]');
  await expect(result).toContainText("3");
  await expect(result).toContainText("custom fields will be created");

  await page.click('[data-testid="import-commit-qase"]');
  await expect(page.locator('[data-testid="import-message-qase"]')).toContainText(
    "3 test cases imported"
  );
  // "Nested Qase Placeholder" has no cases and is still created, like in Qase.
  await expect(page.locator('[data-testid="import-message-qase"]')).toContainText(
    "3 suites created"
  );

  const find = async (q: string) => {
    const res = await page.request.get(`/api/v1/projects/${E2E.projectSlug}/cases?q=${encodeURIComponent(q)}`);
    const body = await res.json();
    expect(body.data.length).toBeGreaterThan(0);
    return body.data[0];
  };

  // Classic case: columns, step data, params -> datasets, metadata -> custom fields.
  const signIn = await find("Nested Qase sign in with valid credentials");
  expect(signIn.automationStatus).toBe("AUTOMATED");
  expect(signIn.status).toBe("ACTIVE");
  expect(signIn.type).toBe("ACCEPTANCE");
  expect(signIn.priority).toBe("HIGH"); // priority "undefined" -> severity major
  expect(signIn.postconditions).toBe("User session is active");
  expect(signIn.steps[1].data).toBe("username = demo_user");
  expect(signIn.steps[0].data).toBeUndefined();
  expect(signIn.datasets).toHaveLength(2);
  expect(signIn.custom).toMatchObject({
    severity: "major",
    behavior: "positive",
    layer: "e2e",
    flaky: true,
    milestone: "Release 1.0",
    qase_id: "9001",
  });

  // Gherkin + draft + muted.
  const signOut = await find("Nested Qase gherkin sign out");
  expect(signOut.status).toBe("DRAFT");
  expect(signOut.automationStatus).toBe("IN_PROGRESS");
  expect(signOut.muted).toBe(true);
  expect(signOut.steps[0].gherkin).toContain("When I click Sign Out");

  const reset = await find("Nested Qase reset password with an unknown username");
  expect(reset.status).toBe("DEPRECATED");
  expect(reset.type).toBe("OTHER");

  // Step data and postconditions render on the case page.
  await page.goto(`/projects/${E2E.projectSlug}/cases/${signIn.id}`);
  await expect(page.locator('[data-testid="step-data"]')).toContainText("username = demo_user");
  await expect(page.locator('[data-testid="case-postconditions"]')).toContainText("User session is active");
});

// Re-import with "update existing": a case imported before the Qase ID was
// stored is matched by suite + title and completed in place — no duplicate —
// and an identical re-import changes nothing.
async function importQaseJson(page: Page, doc: unknown, upsert: boolean) {
  await page.goto(`/projects/${E2E.projectSlug}/import?tab=qase`);
  if (upsert) await page.check('[data-testid="import-upsert-qase"]');
  await page.setInputFiles('[data-testid="import-file-qase"]', {
    name: "qase-upsert.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(doc)),
  });
  await page.click('[data-testid="import-preview-qase"]');
  await expect(page.locator('[data-testid="import-preview-result-qase"]')).toBeVisible();
}

test(`TC-${TC}-32c Qase re-import updates existing cases instead of duplicating`, async ({ page }) => {
  await login(page);
  const title = "Upsert legacy Qase case";
  const find = async () => {
    const res = await page.request.get(
      `/api/v1/projects/${E2E.projectSlug}/cases?q=${encodeURIComponent(title)}`
    );
    return (await res.json()).data as {
      rev: number;
      automationStatus: string;
      postconditions: string | null;
      tags: string;
      custom: Record<string, unknown>;
    }[];
  };

  // 1. The "old" import: no Qase id, no automation/postconditions.
  await importQaseJson(
    page,
    { cases: [{ title, tags: ["legacy"], steps: [{ action: "Open the app", expected_result: "App opens" }] }] },
    false
  );
  await page.click('[data-testid="import-commit-qase"]');
  await expect(page.locator('[data-testid="import-message-qase"]')).toContainText("1 test cases imported");
  const [before] = await find();
  expect(before.automationStatus).toBe("NOT_AUTOMATED");

  // 2. Re-import the full export in update mode.
  const full = {
    cases: [
      {
        id: 9100,
        title,
        postconditions: "Session cleaned up",
        automation: "automated",
        tags: ["Katalon"],
        steps: [{ action: "Open the app", expected_result: "App opens", data: "url = /home" }],
      },
    ],
  };
  await importQaseJson(page, full, true);
  await expect(page.locator('[data-testid="import-upsert-summary-qase"]')).toContainText("0 new · 1 to update");
  await page.click('[data-testid="import-commit-qase"]');
  await expect(page.locator('[data-testid="import-message-qase"]')).toContainText("1 updated");

  const after = await find();
  expect(after).toHaveLength(1); // updated in place, not duplicated
  expect(after[0].automationStatus).toBe("AUTOMATED");
  expect(after[0].postconditions).toBe("Session cleaned up");
  expect(after[0].custom.qase_id).toBe("9100");
  expect(after[0].tags.split(",").sort()).toEqual(["Katalon", "legacy"]); // merged, not replaced
  expect(after[0].rev).toBe(before.rev + 1);

  // 3. The same file again: matched by Qase ID, nothing to change.
  await importQaseJson(page, full, true);
  await page.click('[data-testid="import-commit-qase"]');
  await expect(page.locator('[data-testid="import-message-qase"]')).toContainText("0 updated, 1 unchanged");
  const again = await find();
  expect(again).toHaveLength(1);
  expect(again[0].rev).toBe(after[0].rev);
});

// Qase exports often repeat a title inside one suite (copied cases, or sibling
// suites with the same name). The earlier import created them in file order,
// so a re-import pairs them up in order instead of skipping them as ambiguous.
test(`TC-${TC}-32d Qase re-import pairs same-title cases in one suite in order`, async ({ page }) => {
  await login(page);
  const title = "Upsert twin Qase case";
  const twins = (withIds: boolean) => ({
    suites: [
      { id: 1, title: "Twin suite", cases: [{ ...(withIds ? { id: 9201 } : {}), title, automation: "is-not-automated" }] },
      { id: 2, title: "Twin suite", cases: [{ ...(withIds ? { id: 9202 } : {}), title, automation: "automated" }] },
    ],
    cases: [],
  });
  const find = async () => {
    const res = await page.request.get(
      `/api/v1/projects/${E2E.projectSlug}/cases?q=${encodeURIComponent(title)}`
    );
    return ((await res.json()).data as { seq: number; automationStatus: string; custom: Record<string, unknown> }[])
      .sort((a, b) => a.seq - b.seq);
  };

  await importQaseJson(page, twins(false), false);
  await page.click('[data-testid="import-commit-qase"]');
  await expect(page.locator('[data-testid="import-message-qase"]')).toContainText("2 test cases imported");

  await importQaseJson(page, twins(true), true);
  await expect(page.locator('[data-testid="import-upsert-summary-qase"]')).toContainText("0 new · 2 to update · 0 skipped");
  await page.click('[data-testid="import-commit-qase"]');
  await expect(page.locator('[data-testid="import-message-qase"]')).toContainText("2 updated");

  const after = await find();
  expect(after).toHaveLength(2);
  expect(after.map((c) => c.custom.qase_id)).toEqual(["9201", "9202"]); // file order <-> seq
  expect(after[1].automationStatus).toBe("AUTOMATED");
});

// Qase suites nest deeper than two levels. The case form's suite select used
// to list only two, so a case in a deeper suite opened with "(no suite)" and a
// save silently moved it out of its suite.
test(`TC-${TC}-32f Case form lists suites at every depth; saving keeps a deep case in its suite`, async ({ page }) => {
  await login(page);
  const title = "Deep suite Qase case";
  const doc = {
    suites: [
      {
        id: 1,
        title: "Deep L1",
        suites: [
          { id: 2, title: "Deep L2", suites: [{ id: 3, title: "Deep L3", suites: [{ id: 4, title: "Deep L4", cases: [{ title }] }] }] },
        ],
      },
    ],
    cases: [],
  };
  await importQaseJson(page, doc, false);
  await page.click('[data-testid="import-commit-qase"]');
  await expect(page.locator('[data-testid="import-message-qase"]')).toContainText("1 test cases imported");

  const res = await page.request.get(`/api/v1/projects/${E2E.projectSlug}/cases?q=${encodeURIComponent(title)}`);
  const caseId = (await res.json()).data[0].id as string;

  await page.goto(`/projects/${E2E.projectSlug}/cases/${caseId}/edit`);
  const select = page.locator('select[name="suiteId"]');
  const selected = () => select.evaluate((el: HTMLSelectElement) => el.selectedOptions[0]?.textContent?.replace(/^[— ]+/, "").trim());
  expect(await selected()).toBe("Deep L4");
  const labels = await select.locator("option").allInnerTexts();
  expect(labels.filter((l) => l.includes("Deep L"))).toEqual(["Deep L1", "— Deep L2", "— — Deep L3", "— — — Deep L4"]);

  await page.click('[data-testid="case-form-submit"]');
  await page.waitForURL(`**/cases/${caseId}`);
  await expect(page.getByText("Deep L4").first()).toBeVisible();
  await page.goto(`/projects/${E2E.projectSlug}/cases/${caseId}/edit`);
  expect(await selected()).toBe("Deep L4");
});

test(`TC-${TC}-33 TestLink import: nested testsuite tree, importance mapping`, async ({
  page,
}) => {
  await login(page);
  await uploadFixture(page, "testlink", "testlink.xml");
  await page.click('[data-testid="import-preview-testlink"]');

  const result = page.locator('[data-testid="import-preview-result-testlink"]');
  await expect(result).toContainText("2");
  await expect(result).toContainText("unknown importance");

  await page.click('[data-testid="import-commit-testlink"]');
  await expect(page.locator('[data-testid="import-message-testlink"]')).toContainText(
    "2 test cases imported"
  );

  const res = await page.request.get(
    `/api/v1/projects/${E2E.projectSlug}/cases?q=Valid login with correct credentials`
  );
  const body = await res.json();
  expect(body.data.length).toBeGreaterThan(0);
});
