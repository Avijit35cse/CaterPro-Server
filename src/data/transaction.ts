import { MongoServerError, type ClientSession } from "mongodb";
import { connectToDatabase } from "../config/database.js";

/**
 * Runs domain writes in a MongoDB transaction when the deployment supports it.
 * Conditional single-document updates keep state safe on standalone development
 * servers that lack replica-set transaction support.
 */
export async function withMongoTransaction<T>(
  operation: (session?: ClientSession) => Promise<T>,
): Promise<T> {
  const mongoClient = await connectToDatabase();
  const session = mongoClient.startSession();

  try {
    return await session.withTransaction(() => operation(session));
  } catch (error) {
    if (
      error instanceof MongoServerError &&
      (error.code === 20 || error.code === 263 || error.codeName === "IllegalOperation")
    ) {
      return operation();
    }
    throw error;
  } finally {
    await session.endSession();
  }
}
