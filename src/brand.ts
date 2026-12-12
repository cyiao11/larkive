// Feishu (open.feishu.cn) and Lark (open.larksuite.com) are one platform on
// two sites. An app lives on one of them, and each site's developer console
// names its pages in its own words: Feishu's in Chinese, Lark's in English
// (as Lark's English docs at open.larksuite.com/document name them).

export type Brand = "feishu" | "lark";

export const BRANDS: readonly Brand[] = ["feishu", "lark"];

export const parseBrand = (value: unknown): Brand | undefined => BRANDS.find((brand) => brand === value);

export interface BrandText {
  readonly name: string;
  readonly site: string;
  // What the person does to create larkive's app from lark-cli's link.
  readonly createApp: string;
  // Batch-importing scopes in the console and publishing a version.
  readonly enableScopes: (count: number, appPage: string, importJson: string) => string;
  readonly authorize: (minutes: number) => string;
}

export const BRAND_TEXT: Readonly<Record<Brand, BrandText>> = {
  feishu: {
    name: "Feishu",
    site: "https://open.feishu.cn",
    createApp:
      "Open the link and confirm to create larkive's app in Feishu (scan the QR code with the Feishu app if it asks). " +
      "If Feishu then sends a release request (自建应用发布申请), approve it.",
    enableScopes: (count, appPage, importJson) =>
      `Open ${appPage}/auth (权限管理), click 批量导入/导出权限 (Batch import/export scopes), paste ${importJson} and confirm adding the ${count} scopes. ` +
      `Then create a version under 版本管理与发布 (${appPage}/version) and publish it, and approve the release request (自建应用发布申请) Feishu sends; in a company, the admin approves it.`,
    authorize: (minutes) => `Open the link and click 授权 (Authorize) within ${minutes} minutes. larkive asks only for read-only access.`,
  },
  lark: {
    name: "Lark",
    site: "https://open.larksuite.com",
    createApp:
      "Open the link and confirm to create larkive's app in Lark (scan the QR code with the Lark mobile app if it asks). " +
      "If Lark then sends a release request, approve it.",
    enableScopes: (count, appPage, importJson) =>
      `Open ${appPage}/auth (Permissions & Scopes), click Batch Actions -> Batch import/export scopes, paste ${importJson} and confirm adding the ${count} scopes. ` +
      `Then create a version under Version Management & Release (${appPage}/version) and publish it, and approve the release request Lark sends; in a company, the admin approves it.`,
    authorize: (minutes) => `Open the link and click Authorize within ${minutes} minutes. larkive asks only for read-only access.`,
  },
};
