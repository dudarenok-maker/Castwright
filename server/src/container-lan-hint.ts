/* ops-2 (#433) -- what a container with LAN mode off says about phone pairing.
   Shared by the two pairing-session routes and the certificate card
   (src/components/lan-cert-status.tsx), so this file imports nothing. The parts
   at odd indexes are what the card shows as code. */
export const CONTAINER_LAN_OFF_PARTS = [
  'Phone and tablet pairing is off in this container. To turn it on (Linux only), download ',
  'docker-compose.lan.yml',
  ' as shown under "Docker (Linux)" in INSTALL.md, then run ',
  'docker compose -f docker-compose.yml -f docker-compose.lan.yml up -d',
  ', keeping any other -f files you already use. Castwright then moves to ',
  'https://localhost:8443',
  ' on the server.',
];

export const CONTAINER_LAN_OFF_HINT = CONTAINER_LAN_OFF_PARTS.join('');
