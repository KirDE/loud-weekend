/** The code of PostgreSQL for a failed statement. */
const sqlState = (error: unknown) =>
  typeof error === "object" && error !== null && "sqlState" in error ? error.sqlState : undefined;

/**
 * PostgreSQL aborted the transaction for a serialization failure or a deadlock, so nothing was stored. After a
 * failed commit, the cause of the error has the code.
 */
export const isWriteConflict = (error: unknown) =>
  [error, error instanceof Error && error.cause].some((failure) =>
    ["40001", "40P01"].includes(String(sqlState(failure))),
  );

/** Another row already has a value that must be unique. */
export const isDuplicate = (error: unknown) => sqlState(error) === "23505";

/** A row that must stay refers to the deleted row, or the row that a new one refers to is missing. */
export const breaksReference = (error: unknown) => {
  const state = sqlState(error);
  return state === "23503" || state === "23001";
};
