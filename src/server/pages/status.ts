/** Not-found, rate-limited, invalid-input and upstream-error pages, and their wording inside a section. */
import type { ErrorBody } from "../../shared/api.ts";
import { NO_STORE, type Page } from "./layout.ts";

const wait = (seconds: number): string => (seconds === 1 ? "1 second" : `${seconds} seconds`);

export const sectionMessage = (error: ErrorBody): string => {
  switch (error._tag) {
    case "NotFound":
      return "There is no data here for this player.";
    case "RateLimited":
    case "UpstreamBusy":
      return `The request limit is used up. Reload in ${wait(error.retryAfterSeconds)}.`;
    case "UpstreamError":
      return "The data source did not answer properly. Reload in a moment.";
    case "InvalidRequest":
      return "This could not be requested.";
  }
};

const page = (status: number, title: string, text: string, headers: Record<string, string> = {}): Page => ({
  status,
  title,
  description: text,
  cacheControl: NO_STORE,
  headers,
  body: (h) => [h.h1(title), h.p.children(text), h.p.children(h.a.attr("href", "/").children("Search for a player"))],
});

export const notFoundPage = (): Page =>
  page(404, "Not found", "Nothing matches this address. Check the address, then search again.");

export const methodNotAllowedPage = (): Page =>
  page(405, "Method not allowed", "Pages on this site can only be read.", { allow: "GET, HEAD" });

export const crashedPage = (): Page =>
  page(500, "Something went wrong", "This page could not be built. Reload in a moment.");

export const errorPage = (error: ErrorBody): Page => {
  switch (error._tag) {
    case "NotFound":
      return notFoundPage();
    case "RateLimited":
      return page(429, "Too many requests", sectionMessage(error), {
        "retry-after": String(error.retryAfterSeconds),
      });
    case "UpstreamBusy":
      return page(503, "Data source busy", sectionMessage(error), {
        "retry-after": String(error.retryAfterSeconds),
      });
    case "UpstreamError":
      return page(
        502,
        "Data source unavailable",
        error.message.startsWith("Account ") ? error.message : sectionMessage(error),
      );
    case "InvalidRequest":
      return page(400, "Invalid request", `The address has a problem: ${error.message}.`);
  }
};
