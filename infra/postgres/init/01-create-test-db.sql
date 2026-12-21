-- Runs once, when the Postgres volume is first initialised.
-- The integration test suite resets cie_test on every run.
CREATE DATABASE cie_test;
