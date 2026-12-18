# TLS test fixtures

Generated test-only certificates for the Node TLS 1.3 mesh tests
(`tests/chain-tls-mesh.test.mjs`). They are committed solely so the test suite
and reviewers can reproduce mTLS behavior without external tooling.

- `ca.pem`: test CA (private key intentionally not committed).
- `peer-a` .. `peer-d`: CA-signed leaf certs (SAN `DNS:localhost, IP:127.0.0.1`,
  EKU serverAuth+clientAuth) used by the four test peers.
- `peer-e`: CA-signed leaf cert not registered in the mesh `peerCerts` map,
  used to verify unknown-certificate rejection.

Never use these keys outside tests.
