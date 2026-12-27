import { z } from "zod";
import {
  SearchCardsParamsSchema,
  GetCardParamsSchema,
  GetCardPricesParamsSchema,
  RandomCardParamsSchema,
  SearchSetsParamsSchema,
  BuildQueryParamsSchema,
  ValidationError,
} from "../types/mcp-types.js";
import {
  validateScryfallQuery as validateScryfallQueryCore,
  type ValidationResult as QueryValidationResult,
} from "./query-validator.js";
import {
  isSupportedScryfallLanguage,
  SCRYFALL_LANGUAGE_CODES,
} from "./scryfall-languages.js";

/** Keep manually validated counts in sync with the advertised tool schema. */
export function validateCount(
  value: unknown,
  label: string,
  schema: { minimum: number; maximum: number; default: number }
): number {
  const count = value === undefined ? schema.default : value;
  if (typeof count !== "number" || !Number.isInteger(count) ||
      count < schema.minimum || count > schema.maximum) {
    throw new ValidationError(
      `${label} must be between ${schema.minimum} and ${schema.maximum} (whole numbers only)`
    );
  }
  return count;
}

/**
 * Validates search cards parameters
 */
export function validateSearchCardsParams(params: unknown) {
  try {
    return SearchCardsParamsSchema.parse(params);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const firstError = error.errors[0];
      throw new ValidationError(
        `Invalid parameter '${firstError.path.join(".")}': ${firstError.message}`,
        firstError.path.join(".")
      );
    }
    throw error;
  }
}

/**
 * Validates get card parameters
 */
export function validateGetCardParams(params: unknown) {
  try {
    return GetCardParamsSchema.parse(params);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const firstError = error.errors[0];
      throw new ValidationError(
        `Invalid parameter '${firstError.path.join(".")}': ${firstError.message}`,
        firstError.path.join(".")
      );
    }
    throw error;
  }
}

/**
 * Validates get card prices parameters
 */
export function validateGetCardPricesParams(params: unknown) {
  try {
    return GetCardPricesParamsSchema.parse(params);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const firstError = error.errors[0];
      throw new ValidationError(
        `Invalid parameter '${firstError.path.join(".")}': ${firstError.message}`,
        firstError.path.join(".")
      );
    }
    throw error;
  }
}

/**
 * Validates random card parameters
 */
export function validateRandomCardParams(params: unknown) {
  try {
    return RandomCardParamsSchema.parse(params);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const firstError = error.errors[0];
      throw new ValidationError(
        `Invalid parameter '${firstError.path.join(".")}': ${firstError.message}`,
        firstError.path.join(".")
      );
    }
    throw error;
  }
}

/**
 * Validates search sets parameters
 */
export function validateSearchSetsParams(params: unknown) {
  try {
    return SearchSetsParamsSchema.parse(params);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const firstError = error.errors[0];
      throw new ValidationError(
        `Invalid parameter '${firstError.path.join(".")}': ${firstError.message}`,
        firstError.path.join(".")
      );
    }
    throw error;
  }
}

/**
 * Validates build query parameters
 */
export function validateBuildQueryParams(params: unknown) {
  try {
    return BuildQueryParamsSchema.parse(params);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const firstError = error.errors[0];
      const fieldPath = firstError.path.join(".");

      // Provide helpful error messages for common issues
      let message = `Invalid parameter '${fieldPath}': ${firstError.message}`;

      if (fieldPath === "natural_query" && firstError.code === "too_small") {
        message =
          "Natural query cannot be empty. Please provide a description of what you want to find.";
      } else if (fieldPath === "natural_query" && firstError.code === "too_big") {
        message = "Natural query is too long. Please keep it under 500 characters.";
      } else if (fieldPath === "format" && firstError.code === "invalid_enum_value") {
        message = `Invalid format. Valid formats are: standard, modern, legacy, vintage, commander, pioneer, brawl, pauper, penny, historic, alchemy.`;
      } else if (fieldPath === "optimize_for" && firstError.code === "invalid_enum_value") {
        message = `Invalid optimization strategy. Valid options are: precision, recall, discovery, budget.`;
      } else if (fieldPath === "max_results") {
        message = "Max results must be between 1 and 175.";
      }

      throw new ValidationError(message, fieldPath);
    }
    throw error;
  }
}

export type ValidationResult = QueryValidationResult;

export function validateScryfallQuerySync(query: string): ValidationResult {
  return validateScryfallQueryCore(query);
}

export function validateScryfallQuery(query: string): Promise<ValidationResult> {
  return Promise.resolve(validateScryfallQuerySync(query));
}

/**
 * Validates card identifier format
 */
export function validateCardIdentifier(identifier: string): void {
  if (!identifier || identifier.trim().length === 0) {
    throw new ValidationError("Card identifier cannot be empty");
  }

  // Check if it's a UUID (Scryfall ID)
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (uuidRegex.test(identifier)) {
    return; // Valid UUID
  }

  // Check if it's a set code + collector number format (e.g., "dom/123")
  const setCollectorRegex = /^[a-z0-9]{3,4}\/\d+[a-z]?$/i;
  if (setCollectorRegex.test(identifier)) {
    return; // Valid set/collector format
  }

  // Otherwise, assume it's a card name - validate basic constraints
  if (identifier.length > 200) {
    throw new ValidationError("Card name is too long (max 200 characters)");
  }

  // Check for potentially problematic characters
  if (/[<>{}[\]\\]/.test(identifier)) {
    throw new ValidationError("Card name contains invalid characters");
  }
}

/**
 * Validates set code format
 */
export function validateSetCode(setCode: string): void {
  if (!/^[a-z0-9]{3,4}$/i.test(setCode)) {
    throw new ValidationError("Set code must be 3-4 alphanumeric characters");
  }
}

/**
 * Validates language code format
 */
export function validateLanguageCode(langCode: string): void {
  if (!isSupportedScryfallLanguage(langCode)) {
    throw new ValidationError(
      `Invalid language code. Supported languages: ${SCRYFALL_LANGUAGE_CODES.join(", ")}`
    );
  }
}

/**
 * Validates date string format (ISO 8601)
 */
export function validateDateString(dateStr: string): void {
  const date = new Date(dateStr);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || isNaN(date.getTime()) ||
      date.toISOString().slice(0, 10) !== dateStr) {
    throw new ValidationError("Invalid date format. Use ISO 8601 format (YYYY-MM-DD)");
  }

  // Check if the date is reasonable (not too far in the past or future)
  const now = new Date();
  const minDate = new Date("1993-01-01"); // Magic's first release
  const maxDate = new Date(now.getFullYear() + 5, 11, 31); // 5 years in the future

  if (date < minDate || date > maxDate) {
    throw new ValidationError("Date must be between 1993 and 5 years from now");
  }
}
