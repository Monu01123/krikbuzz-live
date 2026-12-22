import webPush from 'web-push';
import { TEAMS } from './cricket.js';
import { HttpError } from './store.js';

function isPushService(host) {
  return host === 'fcm.googleapis.com' || host === 'updates.push.services.mozilla.com'
    || host === 'web.push.apple.com' || host.endsWith('.push.apple.com')
    || host.endsWith('.notify.windows.com');
}

export function parseSubscription(input) {
  const { endpoint, keys } = input;
  const url = typeof endpoint === 'string' && endpoint.length <= 2000 && URL.parse(endpoint);
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash
    || url.pathname === '/' || !isPushService(url.hostname)) {
    throw new HttpError(400, 'This browser push endpoint is unsupported.');
  }
  const { p256dh, auth } = keys ?? {};
  if (typeof p256dh !== 'string' || !/^[\w-]{87}$/.test(p256dh)
    || Buffer.from(p256dh, 'base64url')[0] !== 4
    || typeof auth !== 'string' || !/^[\w-]{22}$/.test(auth)) {
    throw new HttpError(400, 'A complete browser push subscription is required.');
  }
  return { endpoint: url.href, keys: { p256dh, auth } };
}

export function createWicketPush(store, subject, send = webPush.sendNotification) {
  const keys = store.pushIdentity(() => webPush.generateVAPIDKeys());
  const options = { vapidDetails: { subject, ...keys }, TTL: 90, urgency: 'high', timeout: 5000 };
  return {
    publicKey: keys.publicKey,
    async notify(ball) {
      const batting = TEAMS.find(team => team.code === ball.score.batting).name;
      const payload = JSON.stringify({
        type: 'wicket', seq: ball.seq, title: 'Wicket! ' + ball.batter + ' is out',
        body: batting + ' ' + ball.score.runs + '/' + ball.score.wickets + ' after ' + ball.score.overs + ' overs.',
      });
      const subscriptions = store.listPushSubscriptions();
      for (let index = 0; index < subscriptions.length; index += 12) {
        const batch = subscriptions.slice(index, index + 12);
        await Promise.all(batch.map(async row => {
          const subscription = { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } };
          try {
            await send(subscription, payload, options);
          } catch (error) {
            if ([404, 410].includes(error.statusCode)) store.removePushSubscription(row.endpoint, row.auth);
            else console.warn('Wicket push failed:', error.statusCode || error.code || 'transport error');
          }
        }));
      }
    },
  };
}
