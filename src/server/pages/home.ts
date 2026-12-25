/** The search form, which doubles as the invalid-input state, and the redirect it submits to. */
import { isRiotName, isRiotTag, PLATFORMS, REGIONS } from "../../shared/api.ts";
import { PLATFORM_NAMES, playerPath, platformOf, REGION_NAMES } from "./format.ts";
import { type H, NO_STORE, type Page } from "./layout.ts";

export interface Form {
  readonly name: string;
  readonly tag: string;
  readonly region: string;
  readonly platform: string;
}
export type FieldErrors = Partial<Record<keyof Form, string>>;

const EMPTY: Form = { name: "", tag: "", region: "eu", platform: "pc" };

const textField = (h: H, id: "name" | "tag", label: string, form: Form, errors: FieldErrors, max: number) => {
  const error = errors[id];
  const first = (errors.name === undefined ? "tag" : "name") === id && error !== undefined;
  const input = h.input
    .attr("id", id)
    .attr("name", id)
    .attr("type", "text")
    // Tag stays optional in the browser: a whole Name#TAG pasted into Name has to reach the server.
    .attr("required", id === "name" ? "" : undefined)
    .attr("maxlength", String(max))
    .attr("autocomplete", "off")
    .attr("autocapitalize", "off")
    .attr("spellcheck", "false")
    .attr("aria-invalid", error === undefined ? undefined : "true")
    .attr("aria-describedby", error === undefined ? undefined : `${id}-error`)
    .attr("autofocus", first ? "" : undefined)
    .value(form[id]);
  return h.p.children([
    h.label.attr("for", id).children(label),
    h.br,
    input,
    error !== undefined && h.span.attr("id", `${id}-error`).class("loss error").children(error),
  ]);
};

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
    cacheControl: failed ? NO_STORE : "public, max-age=3600",
    body: (h) => [
      h.h1("Valorant player stats"),
      failed &&
        h.p
          .class("notice")
          .attr("role", "alert")
          .children(["That search can't run. ", Object.values(errors).join(" ")]),
      h.p.children(
        "Enter a Riot ID to see rank, rating history and recent matches. You can paste a whole Name#TAG into Name.",
      ),
      h.form
        .attr("action", "/search")
        .attr("method", "get")
        .children([
          textField(h, "name", "Name", form, errors, 41),
          textField(h, "tag", "Tag", form, errors, 8),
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

/** Turns the form's query into the player's address, or the form again with what is wrong. */
export const search = (params: URLSearchParams): { readonly location: string } | Page => {
  let name = (params.get("name") ?? "").trim();
  let tag = (params.get("tag") ?? "").trim().replace(/^#/, "");
  // A whole Riot ID pasted into the name field.
  const hash = name.indexOf("#");
  if (hash >= 0 && tag === "") [name, tag] = [name.slice(0, hash).trim(), name.slice(hash + 1).trim()];
  const form: Form = { name, tag, region: params.get("region") ?? "", platform: params.get("platform") ?? "pc" };
  const errors: FieldErrors = {
    ...(isRiotName(name) ? {} : { name: "Enter a name of 1 to 32 characters, without / # or ?." }),
    ...(isRiotTag(tag) ? {} : { tag: "Enter a tag of 1 to 8 letters or digits." }),
    ...((REGIONS as ReadonlyArray<string>).includes(form.region) ? {} : { region: "Choose a region." }),
    ...((PLATFORMS as ReadonlyArray<string>).includes(form.platform) ? {} : { platform: "Choose a platform." }),
  };
  if (Object.keys(errors).length > 0) return homePage(form, errors);
  return { location: playerPath(form.region, name, tag, platformOf(form.platform)) };
};
