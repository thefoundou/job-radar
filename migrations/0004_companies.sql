-- Company profiles shown on each posting: LinkedIn page, NYC office (address + map pin) and
-- people to reach out to. Keyed by the same company name as jobs.company / boards.company.
-- The seed below was researched 2026-11-28; the Claude prep routine fills gaps and contacts
-- through PATCH /api/companies/<name> when a job is flagged.
CREATE TABLE companies (
  name           TEXT PRIMARY KEY,
  linkedin_url   TEXT,
  website        TEXT,
  office_address TEXT,
  office_note    TEXT,
  lat            REAL,
  lng            REAL,
  contacts       TEXT NOT NULL DEFAULT '[]',  -- JSON [{name, title, url, location?, note?}]
  contacts_updated_at TEXT,
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Geocoding results (OpenStreetMap Nominatim), so each place is looked up once.
CREATE TABLE geocache (
  query      TEXT PRIMARY KEY,
  lat        REAL,
  lng        REAL,
  fetched_at TEXT NOT NULL
);

INSERT INTO companies (name, linkedin_url, office_address, office_note, lat, lng) VALUES
  ('Datadog', 'https://www.linkedin.com/company/datadog/', '620 8th Avenue, New York, NY 10018', NULL, 40.755897, -73.989273),
  ('MongoDB', 'https://www.linkedin.com/company/mongodbinc/', '1633 Broadway, New York, NY 10019', NULL, 40.762093, -73.984656),
  ('Squarespace', 'https://www.linkedin.com/company/squarespace/', '225 Varick Street, New York, NY 10014', NULL, 40.728982, -74.005664),
  ('Betterment', 'https://www.linkedin.com/company/betterment/', NULL, NULL, NULL, NULL),
  ('Oscar Health', 'https://www.linkedin.com/company/oscar-health/', '75 Varick Street, New York, NY 10013', NULL, 40.723344, -74.006573),
  ('Peloton', 'https://www.linkedin.com/company/onepeloton/', '441 9th Avenue, New York, NY 10001', NULL, 40.753765, -73.996265),
  ('Justworks', 'https://www.linkedin.com/company/justworks/', '55 Water Street, New York, NY 10041', NULL, 40.703226, -74.009067),
  ('Stripe', 'https://www.linkedin.com/company/stripe/', '199 Water Street, New York, NY 10038', 'Per business directories, not confirmed on stripe.com', 40.706866, -74.004353),
  ('Figma', 'https://www.linkedin.com/company/figma/', NULL, NULL, NULL, NULL),
  ('Affirm', 'https://www.linkedin.com/company/affirm/', '500 7th Avenue, New York, NY 10018', NULL, 40.753134, -73.989297),
  ('SeatGeek', 'https://www.linkedin.com/company/seatgeek/', '902 Broadway, New York, NY 10010', NULL, 40.73934, -73.989393),
  ('Brex', 'https://www.linkedin.com/company/brex/', NULL, NULL, NULL, NULL),
  ('Robinhood', 'https://www.linkedin.com/company/robinhood/', '841 Broadway, New York, NY 10003', 'Per lease report; earlier office was 826 Broadway', 40.734204, -73.991107),
  ('Chime', 'https://www.linkedin.com/company/chime/', '122 5th Avenue, New York, NY 10011', 'New Flatiron office opened Sept 2026', 40.738267, -73.992186),
  ('Glossier', 'https://www.linkedin.com/company/glossier/', NULL, NULL, NULL, NULL),
  ('Zocdoc', 'https://www.linkedin.com/company/zocdoc/', '568 Broadway, New York, NY 10012', NULL, 40.724354, -73.997498),
  ('Yext', 'https://www.linkedin.com/company/yext/', '61 9th Avenue, New York, NY 10011', NULL, 40.741611, -74.005149),
  ('Gemini', NULL, '600 3rd Avenue, New York, NY 10016', NULL, 40.749323, -73.975891),
  ('Taboola', 'https://www.linkedin.com/company/taboola/', NULL, NULL, NULL, NULL),
  ('Cockroach Labs', 'https://www.linkedin.com/company/cockroach-labs/', '125 West 25th Street, New York, NY 10001', NULL, 40.744582, -73.992586),
  ('Mercury', NULL, NULL, NULL, NULL, NULL),
  ('Airtable', 'https://www.linkedin.com/company/airtable/', NULL, NULL, NULL, NULL),
  ('Ramp', 'https://www.linkedin.com/company/ramp/', '28 West 23rd Street, New York, NY 10010', NULL, 40.741933, -73.990899),
  ('Runway', NULL, NULL, NULL, NULL, NULL),
  ('Vanta', NULL, NULL, NULL, NULL, NULL),
  ('Hex', NULL, NULL, NULL, NULL, NULL),
  ('Modal', 'https://www.linkedin.com/company/modal-labs/', '233 Spring Street, New York, NY 10013', 'Spring Street HQ; reported move to 32 Avenue of the Americas in mid-2027', 40.725709, -74.004837),
  ('Notion', 'https://www.linkedin.com/company/notionhq/', '75 Varick Street, New York, NY 10013', NULL, 40.723285, -74.006397),
  ('Linear', NULL, NULL, NULL, NULL, NULL),
  ('Writer', NULL, NULL, NULL, NULL, NULL),
  ('Harvey', 'https://www.linkedin.com/company/harvey-ai/', '1 Madison Avenue, New York, NY 10010', 'Per landlord lease announcement; earlier office was 315 Park Ave S', 40.74083, -73.986807),
  ('Decagon', NULL, NULL, NULL, NULL, NULL),
  ('Sierra', NULL, '11 East 26th Street, New York, NY 10010', 'Newer NYC office (lease reported May 2026); first office was 375 West Broadway', 40.743421, -73.987246),
  ('Rogo', NULL, '360 Park Avenue South, New York, NY 10010', 'Per Empire State Development press release', 40.741973, -73.985293),
  ('Cohere', 'https://www.linkedin.com/company/cohere-ai/', NULL, NULL, NULL, NULL),
  ('Perplexity', 'https://www.linkedin.com/company/perplexity-ai/', '841 Broadway, New York, NY 10003', '4th floor of 841–853 Broadway (lease reported Feb 2026)', 40.734204, -73.991107),
  ('OpenAI', 'https://www.linkedin.com/company/openai/', '295 Lafayette Street, New York, NY 10012', 'Puck Building (lease reported Oct 2024)', 40.724643, -73.995386),
  ('Baseten', 'https://www.linkedin.com/company/baseten/', NULL, NULL, NULL, NULL),
  ('Replit', NULL, NULL, NULL, NULL, NULL),
  ('Warp', NULL, NULL, NULL, NULL, NULL),
  ('Spotify', 'https://www.linkedin.com/company/spotify/', '150 Greenwich Street, New York, NY 10007', '4 World Trade Center', 40.710286, -74.011985),
  ('Palantir', 'https://www.linkedin.com/company/palantir-technologies/', NULL, NULL, NULL, NULL),
  ('Ro', 'https://www.linkedin.com/company/ro/', '625 6th Avenue, New York, NY 10011', NULL, 40.740211, -73.994987);
