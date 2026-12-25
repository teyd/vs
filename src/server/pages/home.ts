/** The search form, which doubles as the invalid-input state, and the redirect it submits to. */
import { isRiotName, isRiotTag, PLATFORMS, REGIONS } from "../../shared/api.ts";
import { PLATFORM_NAMES, playerPath, platformOf, REGION_NAMES } from "./format.ts";
import { type H, NO_STORE, type Page, CACHE_STATIC } from "./layout.ts";

export interface Form {
  readonly riotId: string;
  readonly region: string;
  readonly platform: string;
}
export type FieldErrors = Partial<Record<keyof Form, string>>;

const EMPTY: Form = { riotId: "", region: "eu", platform: "pc" };

const riotIdField = (h: H, form: Form, error: string | undefined) =>
  h.p.children([
    h.label.attr("for", "riot-id").children("Riot ID"),
    h.br,
    h.input
      .attr("id", "riot-id")
      .attr("name", "riot-id")
      .attr("type", "text")
      .attr("required", "")
      .attr("placeholder", "name#tag")
      // Generous: the browser counts UTF-16 units, the server counts characters.
      .attr("maxlength", "80")
      .attr("autocomplete", "off")
      .attr("autocapitalize", "off")
      .attr("spellcheck", "false")
      .attr("aria-invalid", error === undefined ? undefined : "true")
      .attr("aria-describedby", error === undefined ? undefined : "riot-id-error")
      .attr("autofocus", error === undefined ? undefined : "")
      .value(form.riotId),
    error !== undefined && h.span.attr("id", "riot-id-error").class("loss error").children(error),
  ]);

const select = (
  h: H,
  id: "region" | "platform",
  label: string,
  value: string,
  options: ReadonlyArray<readonly [string, string]>,
) =>
  h.p.children([
    h.label.attr("for", id).children(label),
    h.br,
    h.select
      .attr("id", id)
      .attr("name", id)
      .children(
        options.map(([key, text]) =>
          h.option
            .key(key)
            .attr("value", key)
            .attr("selected", key === value ? "" : undefined)
            .children(text),
        ),
      ),
  ]);

export const homePage = (form: Form = EMPTY, errors: FieldErrors = {}): Page => {
  const failed = Object.keys(errors).length > 0;
  return {
    status: failed ? 400 : 200,
    title: failed ? "Check your search" : "Valorant player stats",
    description: "Look up a Valorant player's rank, rating history and recent matches.",
    cacheControl: failed ? NO_STORE : CACHE_STATIC,
    body: (h) => [
      h.h1("Valorant player stats"),
      failed &&
        h.p
          .class("notice")
          .attr("role", "alert")
          .children(["That search can't run. ", Object.values(errors).join(" ")]),
      h.p.children("Enter a Riot ID as name#tag to see rank, rating history and recent matches."),
      h.form
        .attr("action", "/search")
        .attr("method", "get")
        .children([
          riotIdField(h, form, errors.riotId),
          select(
            h,
            "region",
            "Region",
            form.region,
            REGIONS.map((r) => [r, REGION_NAMES[r] ?? r] as const),
          ),
          select(
            h,
            "platform",
            "Platform",
            form.platform,
            PLATFORMS.map((p) => [p, PLATFORM_NAMES[p]] as const),
          ),
          h.p.children(h.button.attr("type", "submit").children("Search player")),
        ]),
    ],
  };
};

/** Splits `name#tag` at the last `#`; the message says what is wrong with it. */
const parseRiotId = (value: string): { readonly name: string; readonly tag: string } | string => {
  const hash = value.lastIndexOf("#");
  if (hash < 0) return "Add the tag after a #, like name#tag.";
  const name = value.slice(0, hash).trim();
  const tag = value.slice(hash + 1).trim();
  if (!isRiotName(name)) return "Before the #, enter a name of 1 to 32 characters without / # or ?.";
  if (!isRiotTag(tag)) return "After the #, enter a tag of 1 to 8 letters or digits.";
  return { name, tag };
};

/** Turns the form's query into the player's address, or the form again with what is wrong. */
export const search = (params: URLSearchParams): { readonly location: string } | Page => {
  const form: Form = {
    riotId: (params.get("riot-id") ?? "").trim(),
    region: params.get("region") ?? "",
    platform: params.get("platform") ?? "pc",
  };
  const parsed = parseRiotId(form.riotId);
  const errors: FieldErrors = {
    ...(typeof parsed === "string" ? { riotId: parsed } : {}),
    ...((REGIONS as ReadonlyArray<string>).includes(form.region) ? {} : { region: "Choose a region." }),
    ...((PLATFORMS as ReadonlyArray<string>).includes(form.platform) ? {} : { platform: "Choose a platform." }),
  };
  if (typeof parsed === "string" || Object.keys(errors).length > 0) return homePage(form, errors);
  return { location: playerPath(form.region, parsed.name, parsed.tag, platformOf(form.platform)) };
};
