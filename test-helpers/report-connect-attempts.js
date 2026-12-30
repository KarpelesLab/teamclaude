// Preloaded into a server child (NODE_OPTIONS=--import=<this file>) to print
// the connect attempt limit in effect whenever it changes, which nothing the
// server answers or logs would show.
import net from 'node:net';

const set = net.setDefaultAutoSelectFamilyAttemptTimeout;
net.setDefaultAutoSelectFamilyAttemptTimeout = (ms) => {
  set(ms);
  console.error(`connect attempt limit: ${net.getDefaultAutoSelectFamilyAttemptTimeout()}`);
};
