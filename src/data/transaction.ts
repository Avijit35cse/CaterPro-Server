import { MongoServerError, type ClientSession } from "mongodb";
import { connectToDatabase } from "../config/database.js";
import { UpstreamServiceError } from "../utils/api-error.js";

export interface MongoTransactionOptions {
  /**
   * Require an actual transaction instead of falling back to non-transactional
   * writes. Payment settlement must never silently settle outside a transaction.
   */
  readonly requireTransaction?: boolean;
}

function isTransactionUnsupported(error: unknown): boolean {
  return (
    error instanceof MongoServerError &&
    (error.code === 20 || error.code === 263 || error.codeName === "IllegalOperation")
  );
}

/**
 * Runs domain writes in a MongoDB transaction when the deployment supports it.
 * Conditional single-document updates keep state safe on standalone development
 * servers that lack replica-set transaction support.
 */
export async function withMongoTransaction<T>(
  operation: (session?: ClientSession) => Promise<T>,
  options: MongoTransactionOptions = {},
): Promise<T> {
  const mongoClient = await connectToDatabase();
  const session = mongoClient.startSession();

  try {
    return await session.withTransaction(() => operation(session));
  } catch (error) {
    if (isTransactionUnsupported(error)) {
      if (options.requireTransaction) {
        throw new UpstreamServiceError(
          "MongoDB replica-set transaction support is required for payment settlement.",
        );
      }
      return operation();
    }
    throw error;
  } finally {
    await session.endSession();
  }
}
