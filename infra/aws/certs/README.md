# Certificate authority for RDS

`rds-us-east-1.pem` is Amazon's public root certificate for databases in us-east-1 (`rds-ca-rsa2048-g1`,
valid until 2061). The services check the database's certificate against it, so they never send
anything to a server that only claims to be the database. It is not a secret.

Taken on 2026-12-23 from <https://truststore.pki.rds.amazonaws.com/us-east-1/us-east-1-bundle.pem>.
SHA-256 fingerprint: `E4:CE:41:D0:69:F4:BD:CD:B7:14:25:90:58:96:1E:E4:2E:D1:8C:F2:BF:62:7A:3D:64:7A:FF:25:43:7D:4B:68`

For another region, save the *RSA2048 G1* certificate from that region's bundle as `rds-<region>.pem`.
Only one certificate per file: Prisma reads the first.
