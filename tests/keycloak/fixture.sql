CREATE DATABASE lo;
CREATE DATABASE x;
CREATE TABLE lo.observations (
    Timestamp DateTime64(9) DEFAULT now64(9),
    marker String,
    ServiceName String DEFAULT 'observe',
    SeverityText String DEFAULT 'INFO'
) ENGINE=MergeTree ORDER BY Timestamp;
CREATE TABLE x.observations (marker String) ENGINE=MergeTree ORDER BY tuple();
INSERT INTO lo.observations (marker) VALUES ('lo-observation');
INSERT INTO x.observations VALUES ('x-observation');
CREATE USER reader IDENTIFIED WITH sha256_password BY 'isolated-reader' SETTINGS readonly=2;
GRANT SELECT ON lo.observations TO reader;
