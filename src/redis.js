import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';

export async function connectBroker(url, channel, receive) {
  let started = false;
  const publisher = createClient({
    url,
    disableOfflineQueue: true,
    socket: {
      connectTimeout: 3000,
      reconnectStrategy: retries => started ? Math.min(100 * (retries + 1), 2000) : false,
    },
  });
  const subscriber = publisher.duplicate();
  const origin = randomUUID();
  const report = error => console.warn('Redis:', error.message);
  publisher.on('error', report);
  subscriber.on('error', report);

  function close() {
    for (const client of [publisher, subscriber]) if (client.isOpen) client.destroy();
  }

  try {
    await Promise.all([publisher.connect(), subscriber.connect()]);
    await subscriber.subscribe(channel, payload => {
      try {
        const envelope = JSON.parse(payload);
        if (envelope.origin !== origin && envelope.event) receive(envelope.event);
      } catch (error) {
        report(error);
      }
    });
    started = true;
  } catch (error) {
    close();
    throw error;
  }

  return {
    publish(event) {
      if (publisher.isReady) {
        void publisher.publish(channel, JSON.stringify({ origin, event })).catch(report);
      }
    },
    close,
  };
}
