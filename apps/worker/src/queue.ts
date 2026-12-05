export async function handleQueue(batch: MessageBatch<unknown>, process: (body: unknown) => Promise<void>) {
  await Promise.all(batch.messages.map(async message => {
    try {
      await process(message.body);
      message.ack();
    } catch {
      console.error(JSON.stringify({ event: "queue_job_failed" }));
      message.retry();
    }
  }));
}
