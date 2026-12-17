const controllers = new Map<string, AbortController>();

export function registerJobCancellation(
  jobId: string,
  controller: AbortController,
): () => void {
  controllers.set(jobId, controller);
  return () => {
    if (controllers.get(jobId) === controller) controllers.delete(jobId);
  };
}

export function abortJob(jobId: string): void {
  controllers.get(jobId)?.abort();
}
