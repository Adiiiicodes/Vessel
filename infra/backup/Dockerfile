# The backup job's image: Postgres 16's client tools, plus the MinIO client.
#
# WHY postgres:16-alpine IS THE BASE and not "some small image with
# postgresql-client installed". pg_dump's custom archive format is versioned,
# and a dump written by a 15 client against a 16 server is a dump a 16
# pg_restore can refuse. Basing this image on the SAME tag the `postgres`
# service runs means the client and the server cannot drift: upgrading one is
# upgrading both, in one line, in one file. It is also an image this host has
# already pulled, which on a laptop at 95% disk is the difference between a
# build that costs nothing and a build that costs 90 MB.
#
# WHY mc IS COPIED OUT OF THE MINIO IMAGE rather than downloaded from dl.min.io.
# Three reasons and all of them are about this host. The build runs under a lock
# with no guarantee of egress; minio/minio is already local because the `minio`
# service runs it; and a `COPY --from` of one 30 MB static Go binary needs no
# package index, no CA bundle and no network. It also pins the client to exactly
# the release the server speaks, which is how `mc ilm` stops being a guess.
FROM minio/minio:latest AS mcbin

FROM postgres:16-alpine

COPY --from=mcbin /usr/bin/mc /usr/local/bin/mc

# mc keeps its alias config under $HOME/.mc and WILL fail to start if it cannot
# write there. The image runs as `postgres` (uid 70) — see below — whose home in
# this base image is /var/lib/postgresql, a directory the postgres server owns
# and this container never uses for a server. A directory of its own instead, so
# nothing in here is writing next to a data directory even by accident.
ENV HOME=/var/lib/vessel-backup \
    MC_CONFIG_DIR=/var/lib/vessel-backup/.mc \
    PATH=/opt/vessel/scripts:$PATH
RUN mkdir -p /var/lib/vessel-backup /opt/vessel/scripts \
    && chown -R postgres:postgres /var/lib/vessel-backup

# NON-ROOT, and it costs nothing here: pg_dump, pg_restore, psql and mc all run
# perfectly well as an unprivileged user, this container mounts no socket and
# needs no capability, and the one thing it holds is a credential to the whole
# database. (It is only the postgres SERVER that refuses to run as root; the
# client tools do not care.)
USER postgres

# NOTHING IS COPIED IN FROM THE REPOSITORY, deliberately. The scripts live in
# /opt/vessel/scripts, which the compose service BIND-MOUNTS read-only from the
# repo's scripts/ directory. That keeps this image's build context at
# infra/backup — four hundred bytes — instead of the repo root, which carries
# node_modules and would make every backup-script typo a multi-minute build on
# a disk that does not have the room. The trade is that this image is not
# runnable on its own; `docker compose run --rm backup ...` is the only
# supported way in, and that is what the runbook documents.
WORKDIR /opt/vessel
ENTRYPOINT ["/opt/vessel/scripts/backup-entrypoint.sh"]
CMD ["schedule"]
