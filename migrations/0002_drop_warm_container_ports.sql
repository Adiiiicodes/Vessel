-- 0002_drop_warm_container_ports.sql
--
-- ADR-0001: sandboxes publish nothing to the host, so a warm container needs no
-- host ports and none can be allocated for it.
--
-- These two columns are not merely unused, they are actively WRONG now. Every
-- container serves its dev server on :3000 and its backend on :5000 INSIDE its
-- own network namespace, so the values would be identical for every row — and
-- `warm_containers_preview_port_key UNIQUE (preview_port)` would then reject the
-- second warm container the pool ever built. A pool capped at one container is a
-- worse failure than a missing column, and it would surface as a 23505 during a
-- refill rather than as anything legible.
--
-- `port_allocations` and the PortAllocator class are deliberately KEPT. Nothing
-- is host-bound today, but the machinery is correct and a genuinely host-bound
-- service later would want it rather than a reinvention. See ADR-0001.

ALTER TABLE warm_containers DROP CONSTRAINT IF EXISTS warm_containers_preview_port_key;
ALTER TABLE warm_containers DROP CONSTRAINT IF EXISTS warm_containers_backend_port_key;

ALTER TABLE warm_containers DROP COLUMN IF EXISTS preview_port;
ALTER TABLE warm_containers DROP COLUMN IF EXISTS backend_port;

-- Reclaim any rows the retired allocator left behind. The table stays.
DELETE FROM port_allocations WHERE port_kind IN ('preview', 'backend');
