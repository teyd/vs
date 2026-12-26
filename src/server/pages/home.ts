/** The search form, which doubles as the invalid-input state, and the redirect it submits to. */
import { Effect } from "effect";
import { isRiotName, isRiotTag } from "../../shared/api.ts";
import { StatsApi } from "../stats-api.ts";
import { errorBody } from "../backend.ts";
import { errorPage, sectionMessage } from "./status.ts";
import { playerPath } from "./format.ts";
import { type H, NO_STORE, type Page, CACHE_STATIC } from "./layout.ts";

const riotIdField = (h: H, value: string, error: string | undefined) =>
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
      .value(value),
    error !== undefined && h.span.attr("role", "alert").attr("id", "riot-id-error").class("loss error").children(error),
  ]);

export const homePage = (value = "", error?: string, status = 400): Page => {
  const failed = error !== undefined;
  return {
    status: failed ? status : 200,
    title: failed ? "Check your search" : "Valorant player stats",
    description: "Look up a Valorant player's rank, rating history and recent matches.",
    cacheControl: failed ? NO_STORE : CACHE_STATIC,
    body: (h) => [
      h.h1("Valorant player stats"),
      h.p.children("Enter a Riot ID as name#tag to see rank, rating history and recent matches."),
      h.form
        .attr("action", "/search")
        .attr("method", "get")
        .children([
          riotIdField(h, value, error),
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
export const search = (params: URLSearchParams) =>
  Effect.gen(function* () {
    const value = (params.get("riot-id") ?? "").trim();
    const parsed = parseRiotId(value);
    if (typeof parsed === "string") return homePage(value, parsed);
    const api = yield* StatsApi;
    return yield* api.account(parsed).pipe(
      Effect.match({
        onSuccess: ({ data }) => ({ location: playerPath(data.puuid) }),
        onFailure: (error) => {
          const body = errorBody(error);
          const page = errorPage(body);
          const message = body._tag === "NotFound" ? "Player not found. Check the name and tag." : sectionMessage(body);
          return { ...homePage(value, message, page.status), ...(page.headers ? { headers: page.headers } : {}) };
        },
      }),
    );
  });
