import { loginAsAdmin } from "../support/auth";
import { expect, test, type Page } from "@playwright/test";
import { z } from "zod";
import {
  defaultInsights,
  insight,
  project,
} from "../../packages/contracts/src/index";

/** Holds matching responses until released, so a search is always typed first. */
async function holdResponses(page: Page, url: string) {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(url, async (route) => {
    await released;
    await route.continue();
  });
  return release;
}

async function createTrend(page: Page, origin: string) {
  await loginAsAdmin(page, origin);
  const created = project.parse(
    await (
      await page.request.post("/api/projects", {
        data: { name: "Field pickers" },
      })
    ).json(),
  );
  const key = z
    .array(z.object({ key: z.string() }))
    .parse(await (await page.request.post(`/api/${created.id}/apikeys`)).json())
    .at(-1)?.key;
  if (!key) throw new Error("Missing API key");
  const ingested = await page.request.post("/api/ingest", {
    headers: { "X-API-KEY": key },
    data: {
      requestId: crypto.randomUUID(),
      events: ["desktop", "mobile"].map((device, index) => ({
        id: crypto.randomUUID(),
        eventType: "purchase",
        personId: `person-${index}`,
        sessionId: `session-${index}`,
        timestamp: new Date(Date.now() - 86400000).toISOString(),
        properties: { device, price: 10 + index },
      })),
    },
  });
  expect(ingested.ok(), await ingested.text()).toBeTruthy();
  const trend = Object.values(defaultInsights).find(
    ({ type }) => type === "Trend",
  );
  const configured = insight.parse({ ...trend, id: 1 });
  if (configured.type !== "Trend") throw new Error("Expected trend");
  const series = configured.config.trend.series?.[0];
  if (!series) throw new Error("Missing trend series");
  configured.config.trend.series = [
    {
      ...series,
      query: {
        ...series.query,
        aggregations: [
          {
            function: "SUM",
            alias: "result_value",
            field: { name: "price", type: "number", isProperty: true },
          },
        ],
      },
    },
  ];
  const response = await page.request.post(`/api/${created.id}/insights`, {
    data: { ...configured, name: "Purchases" },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  const saved = insight.parse(await response.json());
  return {
    projectId: created.id,
    url: `/app/${created.id}/insights/${saved.id}`,
  };
}

test("breakdown fields that load after a search is typed appear without retyping", async ({
  page,
  baseURL,
}) => {
  if (!baseURL) throw new Error("Missing test origin");
  const { projectId, url } = await createTrend(page, baseURL);
  const release = await holdResponses(page, `**/api/${projectId}/schema`);
  await page.goto(url);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const picker = page.getByRole("combobox", { name: "Break down by" });
  await picker.click();
  const search = page.getByPlaceholder("Search field...");
  await search.fill("device");
  await expect(page.getByText("Loading fields...")).toBeVisible();
  await expect(page.getByText("No field found.")).toHaveCount(0);

  release();
  const option = page.getByRole("option", {
    name: "device string",
    exact: true,
  });
  await expect(option).toBeVisible();
  await expect(page.getByRole("option")).toHaveCount(1);
  await expect(page.getByText("Loading fields...")).toHaveCount(0);
  await expect(search).toHaveValue("device");

  // Once loaded, a search without a match still says so.
  await search.fill("unknown");
  await expect(page.getByText("No field found.")).toBeVisible();
  await search.fill("device");
  await option.click();
  await expect(picker).toHaveText("device");
  await expect(page.getByTestId("chart-series")).toHaveCount(2);
});

test("filter and aggregation options that load after a search is typed appear without retyping", async ({
  page,
  baseURL,
}) => {
  if (!baseURL) throw new Error("Missing test origin");
  const { projectId, url } = await createTrend(page, baseURL);
  const releaseFilterFields = await holdResponses(
    page,
    `**/api/${projectId}/schema`,
  );
  const releaseValues = await holdResponses(
    page,
    `**/api/${projectId}/schema/prop/*`,
  );
  await page.goto(url);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("button", { name: "Add Filter", exact: true }).click();
  await page.getByRole("combobox", { name: "Filter field" }).click();
  await page.getByPlaceholder("Search field...").fill("device");
  await expect(page.getByText("Loading fields...")).toBeVisible();
  await expect(page.getByText("No field found.")).toHaveCount(0);
  releaseFilterFields();
  await page
    .getByRole("option", { name: "device string", exact: true })
    .click();

  await page.getByRole("combobox", { name: "Filter value" }).click();
  await page.getByPlaceholder("Enter value", { exact: true }).fill("desk");
  await expect(page.getByRole("option")).toHaveText(["Use “desk”"]);
  releaseValues();
  await page.getByRole("option", { name: "desktop", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Filter value" })).toHaveText(
    "desktop",
  );

  await page.unrouteAll({ behavior: "wait" });
  const releaseProperties = await holdResponses(
    page,
    `**/api/${projectId}/schema`,
  );
  await page.goto(url);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("combobox").filter({ hasText: "price" }).click();
  await page.getByPlaceholder("Search property...").fill("price");
  await expect(page.getByText("Loading properties...")).toBeVisible();
  await expect(page.getByText("No property found.")).toHaveCount(0);
  releaseProperties();
  await expect(
    page.getByRole("option", { name: "price number", exact: true }),
  ).toBeVisible();
});
