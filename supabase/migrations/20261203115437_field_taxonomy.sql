-- supabase/migrations/20261203115437_field_taxonomy.sql
-- Field and subfield taxonomy. Slugs and external ids are stable.
-- Display labels are not stored here. They live in the web messages
-- so a later Spanish or French UI does not rewrite project rows.
--
-- The field and subfield rows are the OpenAlex taxonomy (CC0),
-- snapshotted 2026-12-03: 26 fields and 252 subfields.
-- OpenAlex already has a topic level under subfields. The level enum
-- allows topics, and none are seeded yet, so a later topic gift can
-- attach without renaming fields.
-- Two Stoa fields cover product categories OpenAlex does not model:
-- grassroots-discovery and other.
--
-- Legacy project labels map through legacy_discipline_field_slug.
-- Field studies -> environmental-science
-- Computational models -> computer-science
-- Clinical studies -> medicine
-- Materials -> materials-science
-- Earth systems -> earth-and-planetary-sciences
-- Social research -> social-sciences
-- Grassroots discovery -> grassroots-discovery
-- Other, blank, and anything unrecognized -> other

create type public.taxonomy_level as enum ('field', 'subfield', 'topic');

create table public.taxonomy_nodes (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  parent_id uuid references public.taxonomy_nodes (id) on delete restrict,
  level public.taxonomy_level not null,
  scheme text not null,
  external_id text not null,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  constraint taxonomy_nodes_slug_format check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  constraint taxonomy_nodes_scheme_length check (char_length(scheme) between 1 and 40),
  constraint taxonomy_nodes_external_id_length check (char_length(external_id) between 1 and 80),
  constraint taxonomy_nodes_external_id_key unique (scheme, external_id),
  constraint taxonomy_nodes_sort_order_nonnegative check (sort_order >= 0)
);

create index taxonomy_nodes_parent_id_idx on public.taxonomy_nodes (parent_id);

comment on table public.taxonomy_nodes is
  'Stable field, subfield, and later topic ids. Public read. Admin write. Labels are not stored.';

create or replace function public.guard_taxonomy_node()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  parent_level public.taxonomy_level;
begin
  if tg_op = 'UPDATE' then
    if new.slug is distinct from old.slug
       or new.level is distinct from old.level
       or new.parent_id is distinct from old.parent_id
       or new.scheme is distinct from old.scheme
       or new.external_id is distinct from old.external_id then
      raise exception 'taxonomy identity is stable';
    end if;
  end if;

  if new.level = 'field' then
    if new.parent_id is not null then
      raise exception 'a field has no parent';
    end if;
  elsif new.level = 'subfield' then
    select nodes.level
      into parent_level
      from public.taxonomy_nodes as nodes
     where nodes.id = new.parent_id;
    if parent_level is distinct from 'field' then
      raise exception 'a subfield belongs to a field';
    end if;
  elsif new.level = 'topic' then
    select nodes.level
      into parent_level
      from public.taxonomy_nodes as nodes
     where nodes.id = new.parent_id;
    if parent_level is distinct from 'subfield' then
      raise exception 'a topic belongs to a subfield';
    end if;
  else
    raise exception 'unknown taxonomy level';
  end if;

  return new;
end;
$$;

create trigger taxonomy_nodes_guard
  before insert or update on public.taxonomy_nodes
  for each row execute function public.guard_taxonomy_node();

-- Maps the old free-text discipline values onto field slugs.
-- Kept so the migration can be tested after the column is dropped.
create or replace function public.legacy_discipline_field_slug(label text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case lower(btrim(coalesce(label, '')))
    when '' then 'other'
    when 'field studies' then 'environmental-science'
    when 'computational models' then 'computer-science'
    when 'clinical studies' then 'medicine'
    when 'materials' then 'materials-science'
    when 'earth systems' then 'earth-and-planetary-sciences'
    when 'social research' then 'social-sciences'
    when 'grassroots discovery' then 'grassroots-discovery'
    when 'other' then 'other'
    when 'environmental-science' then 'environmental-science'
    when 'computer-science' then 'computer-science'
    when 'medicine' then 'medicine'
    when 'materials-science' then 'materials-science'
    when 'earth-and-planetary-sciences' then 'earth-and-planetary-sciences'
    when 'social-sciences' then 'social-sciences'
    when 'grassroots-discovery' then 'grassroots-discovery'
    else 'other'
  end;
$$;

insert into public.taxonomy_nodes (slug, parent_id, level, scheme, external_id, sort_order)
values
  ('agricultural-and-biological-sciences', null, 'field', 'openalex', 'fields/11', 0),
  ('arts-and-humanities', null, 'field', 'openalex', 'fields/12', 1),
  ('biochemistry-genetics-and-molecular-biology', null, 'field', 'openalex', 'fields/13', 2),
  ('business-management-and-accounting', null, 'field', 'openalex', 'fields/14', 3),
  ('chemical-engineering', null, 'field', 'openalex', 'fields/15', 4),
  ('chemistry', null, 'field', 'openalex', 'fields/16', 5),
  ('computer-science', null, 'field', 'openalex', 'fields/17', 6),
  ('decision-sciences', null, 'field', 'openalex', 'fields/18', 7),
  ('dentistry', null, 'field', 'openalex', 'fields/35', 8),
  ('earth-and-planetary-sciences', null, 'field', 'openalex', 'fields/19', 9),
  ('economics-econometrics-and-finance', null, 'field', 'openalex', 'fields/20', 10),
  ('energy', null, 'field', 'openalex', 'fields/21', 11),
  ('engineering', null, 'field', 'openalex', 'fields/22', 12),
  ('environmental-science', null, 'field', 'openalex', 'fields/23', 13),
  ('grassroots-discovery', null, 'field', 'stoa', 'stoa/grassroots-discovery', 14),
  ('health-professions', null, 'field', 'openalex', 'fields/36', 15),
  ('immunology-and-microbiology', null, 'field', 'openalex', 'fields/24', 16),
  ('materials-science', null, 'field', 'openalex', 'fields/25', 17),
  ('mathematics', null, 'field', 'openalex', 'fields/26', 18),
  ('medicine', null, 'field', 'openalex', 'fields/27', 19),
  ('neuroscience', null, 'field', 'openalex', 'fields/28', 20),
  ('nursing', null, 'field', 'openalex', 'fields/29', 21),
  ('other', null, 'field', 'stoa', 'stoa/other', 22),
  ('pharmacology-toxicology-and-pharmaceutics', null, 'field', 'openalex', 'fields/30', 23),
  ('physics-and-astronomy', null, 'field', 'openalex', 'fields/31', 24),
  ('psychology', null, 'field', 'openalex', 'fields/32', 25),
  ('social-sciences', null, 'field', 'openalex', 'fields/33', 26),
  ('veterinary', null, 'field', 'openalex', 'fields/34', 27);

insert into public.taxonomy_nodes (slug, parent_id, level, scheme, external_id, sort_order)
select v.slug, parent.id, 'subfield'::public.taxonomy_level, 'openalex', v.external_id, v.sort_order
from (values
  ('agronomy-and-crop-science', 'agricultural-and-biological-sciences', 'subfields/1102', 0),
  ('animal-science-and-zoology', 'agricultural-and-biological-sciences', 'subfields/1103', 1),
  ('aquatic-science', 'agricultural-and-biological-sciences', 'subfields/1104', 2),
  ('ecology-evolution-behavior-and-systematics', 'agricultural-and-biological-sciences', 'subfields/1105', 3),
  ('food-science', 'agricultural-and-biological-sciences', 'subfields/1106', 4),
  ('forestry', 'agricultural-and-biological-sciences', 'subfields/1107', 5),
  ('general-agricultural-and-biological-sciences', 'agricultural-and-biological-sciences', 'subfields/1100', 6),
  ('horticulture', 'agricultural-and-biological-sciences', 'subfields/1108', 7),
  ('insect-science', 'agricultural-and-biological-sciences', 'subfields/1109', 8),
  ('plant-science', 'agricultural-and-biological-sciences', 'subfields/1110', 9),
  ('soil-science', 'agricultural-and-biological-sciences', 'subfields/1111', 10),
  ('archeology-arts-and-humanities', 'arts-and-humanities', 'subfields/1204', 0),
  ('classics', 'arts-and-humanities', 'subfields/1205', 1),
  ('conservation', 'arts-and-humanities', 'subfields/1206', 2),
  ('general-arts-and-humanities', 'arts-and-humanities', 'subfields/1200', 3),
  ('history', 'arts-and-humanities', 'subfields/1202', 4),
  ('history-and-philosophy-of-science', 'arts-and-humanities', 'subfields/1207', 5),
  ('language-and-linguistics', 'arts-and-humanities', 'subfields/1203', 6),
  ('literature-and-literary-theory', 'arts-and-humanities', 'subfields/1208', 7),
  ('museology', 'arts-and-humanities', 'subfields/1209', 8),
  ('music', 'arts-and-humanities', 'subfields/1210', 9),
  ('philosophy', 'arts-and-humanities', 'subfields/1211', 10),
  ('religious-studies', 'arts-and-humanities', 'subfields/1212', 11),
  ('visual-arts-and-performing-arts', 'arts-and-humanities', 'subfields/1213', 12),
  ('aging', 'biochemistry-genetics-and-molecular-biology', 'subfields/1302', 0),
  ('biochemistry', 'biochemistry-genetics-and-molecular-biology', 'subfields/1303', 1),
  ('biophysics', 'biochemistry-genetics-and-molecular-biology', 'subfields/1304', 2),
  ('biotechnology', 'biochemistry-genetics-and-molecular-biology', 'subfields/1305', 3),
  ('cancer-research', 'biochemistry-genetics-and-molecular-biology', 'subfields/1306', 4),
  ('cell-biology', 'biochemistry-genetics-and-molecular-biology', 'subfields/1307', 5),
  ('clinical-biochemistry', 'biochemistry-genetics-and-molecular-biology', 'subfields/1308', 6),
  ('developmental-biology', 'biochemistry-genetics-and-molecular-biology', 'subfields/1309', 7),
  ('endocrinology', 'biochemistry-genetics-and-molecular-biology', 'subfields/1310', 8),
  ('genetics', 'biochemistry-genetics-and-molecular-biology', 'subfields/1311', 9),
  ('molecular-biology', 'biochemistry-genetics-and-molecular-biology', 'subfields/1312', 10),
  ('molecular-medicine', 'biochemistry-genetics-and-molecular-biology', 'subfields/1313', 11),
  ('physiology', 'biochemistry-genetics-and-molecular-biology', 'subfields/1314', 12),
  ('structural-biology', 'biochemistry-genetics-and-molecular-biology', 'subfields/1315', 13),
  ('accounting', 'business-management-and-accounting', 'subfields/1402', 0),
  ('business-and-international-management', 'business-management-and-accounting', 'subfields/1403', 1),
  ('industrial-relations', 'business-management-and-accounting', 'subfields/1410', 2),
  ('management-information-systems', 'business-management-and-accounting', 'subfields/1404', 3),
  ('management-of-technology-and-innovation', 'business-management-and-accounting', 'subfields/1405', 4),
  ('marketing', 'business-management-and-accounting', 'subfields/1406', 5),
  ('organizational-behavior-and-human-resource-management', 'business-management-and-accounting', 'subfields/1407', 6),
  ('strategy-and-management', 'business-management-and-accounting', 'subfields/1408', 7),
  ('tourism-leisure-and-hospitality-management', 'business-management-and-accounting', 'subfields/1409', 8),
  ('bioengineering', 'chemical-engineering', 'subfields/1502', 0),
  ('catalysis', 'chemical-engineering', 'subfields/1503', 1),
  ('chemical-health-and-safety', 'chemical-engineering', 'subfields/1504', 2),
  ('filtration-and-separation', 'chemical-engineering', 'subfields/1506', 3),
  ('fluid-flow-and-transfer-processes', 'chemical-engineering', 'subfields/1507', 4),
  ('process-chemistry-and-technology', 'chemical-engineering', 'subfields/1508', 5),
  ('analytical-chemistry', 'chemistry', 'subfields/1602', 0),
  ('electrochemistry', 'chemistry', 'subfields/1603', 1),
  ('inorganic-chemistry', 'chemistry', 'subfields/1604', 2),
  ('organic-chemistry', 'chemistry', 'subfields/1605', 3),
  ('physical-and-theoretical-chemistry', 'chemistry', 'subfields/1606', 4),
  ('spectroscopy', 'chemistry', 'subfields/1607', 5),
  ('artificial-intelligence', 'computer-science', 'subfields/1702', 0),
  ('computational-theory-and-mathematics', 'computer-science', 'subfields/1703', 1),
  ('computer-graphics-and-computer-aided-design', 'computer-science', 'subfields/1704', 2),
  ('computer-networks-and-communications', 'computer-science', 'subfields/1705', 3),
  ('computer-science-applications', 'computer-science', 'subfields/1706', 4),
  ('computer-vision-and-pattern-recognition', 'computer-science', 'subfields/1707', 5),
  ('hardware-and-architecture', 'computer-science', 'subfields/1708', 6),
  ('human-computer-interaction', 'computer-science', 'subfields/1709', 7),
  ('information-systems', 'computer-science', 'subfields/1710', 8),
  ('signal-processing', 'computer-science', 'subfields/1711', 9),
  ('software', 'computer-science', 'subfields/1712', 10),
  ('general-decision-sciences', 'decision-sciences', 'subfields/1800', 0),
  ('information-systems-and-management', 'decision-sciences', 'subfields/1802', 1),
  ('management-science-and-operations-research', 'decision-sciences', 'subfields/1803', 2),
  ('statistics-probability-and-uncertainty', 'decision-sciences', 'subfields/1804', 3),
  ('general-dentistry', 'dentistry', 'subfields/3500', 0),
  ('oral-surgery', 'dentistry', 'subfields/3504', 1),
  ('orthodontics', 'dentistry', 'subfields/3505', 2),
  ('periodontics', 'dentistry', 'subfields/3506', 3),
  ('atmospheric-science', 'earth-and-planetary-sciences', 'subfields/1902', 0),
  ('earth-surface-processes', 'earth-and-planetary-sciences', 'subfields/1904', 1),
  ('geochemistry-and-petrology', 'earth-and-planetary-sciences', 'subfields/1906', 2),
  ('geology', 'earth-and-planetary-sciences', 'subfields/1907', 3),
  ('geophysics', 'earth-and-planetary-sciences', 'subfields/1908', 4),
  ('oceanography', 'earth-and-planetary-sciences', 'subfields/1910', 5),
  ('paleontology', 'earth-and-planetary-sciences', 'subfields/1911', 6),
  ('space-and-planetary-science', 'earth-and-planetary-sciences', 'subfields/1912', 7),
  ('economics-and-econometrics', 'economics-econometrics-and-finance', 'subfields/2002', 0),
  ('finance', 'economics-econometrics-and-finance', 'subfields/2003', 1),
  ('general-economics-econometrics-and-finance', 'economics-econometrics-and-finance', 'subfields/2000', 2),
  ('energy-engineering-and-power-technology', 'energy', 'subfields/2102', 0),
  ('fuel-technology', 'energy', 'subfields/2103', 1),
  ('general-energy', 'energy', 'subfields/2100', 2),
  ('nuclear-energy-and-engineering', 'energy', 'subfields/2104', 3),
  ('renewable-energy-sustainability-and-the-environment', 'energy', 'subfields/2105', 4),
  ('aerospace-engineering', 'engineering', 'subfields/2202', 0),
  ('architecture', 'engineering', 'subfields/2216', 1),
  ('automotive-engineering', 'engineering', 'subfields/2203', 2),
  ('biomedical-engineering', 'engineering', 'subfields/2204', 3),
  ('building-and-construction', 'engineering', 'subfields/2215', 4),
  ('civil-and-structural-engineering', 'engineering', 'subfields/2205', 5),
  ('computational-mechanics', 'engineering', 'subfields/2206', 6),
  ('control-and-systems-engineering', 'engineering', 'subfields/2207', 7),
  ('electrical-and-electronic-engineering', 'engineering', 'subfields/2208', 8),
  ('general-engineering', 'engineering', 'subfields/2200', 9),
  ('industrial-and-manufacturing-engineering', 'engineering', 'subfields/2209', 10),
  ('mechanical-engineering', 'engineering', 'subfields/2210', 11),
  ('mechanics-of-materials', 'engineering', 'subfields/2211', 12),
  ('media-technology', 'engineering', 'subfields/2214', 13),
  ('ocean-engineering', 'engineering', 'subfields/2212', 14),
  ('safety-risk-reliability-and-quality', 'engineering', 'subfields/2213', 15),
  ('ecological-modeling', 'environmental-science', 'subfields/2302', 0),
  ('ecology', 'environmental-science', 'subfields/2303', 1),
  ('environmental-chemistry', 'environmental-science', 'subfields/2304', 2),
  ('environmental-engineering', 'environmental-science', 'subfields/2305', 3),
  ('global-and-planetary-change', 'environmental-science', 'subfields/2306', 4),
  ('health-toxicology-and-mutagenesis', 'environmental-science', 'subfields/2307', 5),
  ('management-monitoring-policy-and-law', 'environmental-science', 'subfields/2308', 6),
  ('nature-and-landscape-conservation', 'environmental-science', 'subfields/2309', 7),
  ('pollution', 'environmental-science', 'subfields/2310', 8),
  ('waste-management-and-disposal', 'environmental-science', 'subfields/2311', 9),
  ('water-science-and-technology', 'environmental-science', 'subfields/2312', 10),
  ('complementary-and-manual-therapy', 'health-professions', 'subfields/3603', 0),
  ('emergency-medical-services', 'health-professions', 'subfields/3604', 1),
  ('general-health-professions', 'health-professions', 'subfields/3600', 2),
  ('health-information-management', 'health-professions', 'subfields/3605', 3),
  ('medical-laboratory-technology', 'health-professions', 'subfields/3607', 4),
  ('medical-terminology', 'health-professions', 'subfields/3608', 5),
  ('occupational-therapy', 'health-professions', 'subfields/3609', 6),
  ('pharmacy', 'health-professions', 'subfields/3611', 7),
  ('physical-therapy-sports-therapy-and-rehabilitation', 'health-professions', 'subfields/3612', 8),
  ('radiological-and-ultrasound-technology', 'health-professions', 'subfields/3614', 9),
  ('speech-and-hearing', 'health-professions', 'subfields/3616', 10),
  ('applied-microbiology-and-biotechnology', 'immunology-and-microbiology', 'subfields/2402', 0),
  ('immunology', 'immunology-and-microbiology', 'subfields/2403', 1),
  ('microbiology', 'immunology-and-microbiology', 'subfields/2404', 2),
  ('parasitology', 'immunology-and-microbiology', 'subfields/2405', 3),
  ('virology', 'immunology-and-microbiology', 'subfields/2406', 4),
  ('biomaterials', 'materials-science', 'subfields/2502', 0),
  ('ceramics-and-composites', 'materials-science', 'subfields/2503', 1),
  ('electronic-optical-and-magnetic-materials', 'materials-science', 'subfields/2504', 2),
  ('general-materials-science', 'materials-science', 'subfields/2500', 3),
  ('materials-chemistry', 'materials-science', 'subfields/2505', 4),
  ('metals-and-alloys', 'materials-science', 'subfields/2506', 5),
  ('polymers-and-plastics', 'materials-science', 'subfields/2507', 6),
  ('surfaces-coatings-and-films', 'materials-science', 'subfields/2508', 7),
  ('algebra-and-number-theory', 'mathematics', 'subfields/2602', 0),
  ('applied-mathematics', 'mathematics', 'subfields/2604', 1),
  ('computational-mathematics', 'mathematics', 'subfields/2605', 2),
  ('discrete-mathematics-and-combinatorics', 'mathematics', 'subfields/2607', 3),
  ('geometry-and-topology', 'mathematics', 'subfields/2608', 4),
  ('mathematical-physics', 'mathematics', 'subfields/2610', 5),
  ('modeling-and-simulation', 'mathematics', 'subfields/2611', 6),
  ('numerical-analysis', 'mathematics', 'subfields/2612', 7),
  ('statistics-and-probability', 'mathematics', 'subfields/2613', 8),
  ('theoretical-computer-science', 'mathematics', 'subfields/2614', 9),
  ('anatomy', 'medicine', 'subfields/2702', 0),
  ('anesthesiology-and-pain-medicine', 'medicine', 'subfields/2703', 1),
  ('biochemistry-medical', 'medicine', 'subfields/2704', 2),
  ('cardiology-and-cardiovascular-medicine', 'medicine', 'subfields/2705', 3),
  ('clinical-neurology', 'medicine', 'subfields/2728', 4),
  ('complementary-and-alternative-medicine', 'medicine', 'subfields/2707', 5),
  ('critical-care-and-intensive-care-medicine', 'medicine', 'subfields/2706', 6),
  ('dermatology', 'medicine', 'subfields/2708', 7),
  ('emergency-medicine', 'medicine', 'subfields/2711', 8),
  ('endocrinology-diabetes-and-metabolism', 'medicine', 'subfields/2712', 9),
  ('epidemiology', 'medicine', 'subfields/2713', 10),
  ('family-practice', 'medicine', 'subfields/2714', 11),
  ('gastroenterology', 'medicine', 'subfields/2715', 12),
  ('genetics-clinical', 'medicine', 'subfields/2716', 13),
  ('geriatrics-and-gerontology', 'medicine', 'subfields/2717', 14),
  ('health-informatics', 'medicine', 'subfields/2718', 15),
  ('hematology', 'medicine', 'subfields/2720', 16),
  ('hepatology', 'medicine', 'subfields/2721', 17),
  ('immunology-and-allergy', 'medicine', 'subfields/2723', 18),
  ('infectious-diseases', 'medicine', 'subfields/2725', 19),
  ('internal-medicine', 'medicine', 'subfields/2724', 20),
  ('microbiology-medical', 'medicine', 'subfields/2726', 21),
  ('nephrology', 'medicine', 'subfields/2727', 22),
  ('obstetrics-and-gynecology', 'medicine', 'subfields/2729', 23),
  ('oncology', 'medicine', 'subfields/2730', 24),
  ('ophthalmology', 'medicine', 'subfields/2731', 25),
  ('orthopedics-and-sports-medicine', 'medicine', 'subfields/2732', 26),
  ('otorhinolaryngology', 'medicine', 'subfields/2733', 27),
  ('pathology-and-forensic-medicine', 'medicine', 'subfields/2734', 28),
  ('pediatrics-perinatology-and-child-health', 'medicine', 'subfields/2735', 29),
  ('pharmacology-medical', 'medicine', 'subfields/2736', 30),
  ('physiology-medical', 'medicine', 'subfields/2737', 31),
  ('psychiatry-and-mental-health', 'medicine', 'subfields/2738', 32),
  ('public-health-environmental-and-occupational-health', 'medicine', 'subfields/2739', 33),
  ('pulmonary-and-respiratory-medicine', 'medicine', 'subfields/2740', 34),
  ('radiology-nuclear-medicine-and-imaging', 'medicine', 'subfields/2741', 35),
  ('rehabilitation', 'medicine', 'subfields/2742', 36),
  ('reproductive-medicine', 'medicine', 'subfields/2743', 37),
  ('rheumatology', 'medicine', 'subfields/2745', 38),
  ('surgery', 'medicine', 'subfields/2746', 39),
  ('transplantation', 'medicine', 'subfields/2747', 40),
  ('urology', 'medicine', 'subfields/2748', 41),
  ('behavioral-neuroscience', 'neuroscience', 'subfields/2802', 0),
  ('biological-psychiatry', 'neuroscience', 'subfields/2803', 1),
  ('cellular-and-molecular-neuroscience', 'neuroscience', 'subfields/2804', 2),
  ('cognitive-neuroscience', 'neuroscience', 'subfields/2805', 3),
  ('developmental-neuroscience', 'neuroscience', 'subfields/2806', 4),
  ('endocrine-and-autonomic-systems', 'neuroscience', 'subfields/2807', 5),
  ('neurology', 'neuroscience', 'subfields/2808', 6),
  ('sensory-systems', 'neuroscience', 'subfields/2809', 7),
  ('issues-ethics-and-legal-aspects', 'nursing', 'subfields/2910', 0),
  ('leadership-and-management', 'nursing', 'subfields/2911', 1),
  ('nutrition-and-dietetics', 'nursing', 'subfields/2916', 2),
  ('research-and-theory', 'nursing', 'subfields/2922', 3),
  ('drug-discovery', 'pharmacology-toxicology-and-pharmaceutics', 'subfields/3002', 0),
  ('pharmaceutical-science', 'pharmacology-toxicology-and-pharmaceutics', 'subfields/3003', 1),
  ('pharmacology', 'pharmacology-toxicology-and-pharmaceutics', 'subfields/3004', 2),
  ('toxicology', 'pharmacology-toxicology-and-pharmaceutics', 'subfields/3005', 3),
  ('acoustics-and-ultrasonics', 'physics-and-astronomy', 'subfields/3102', 0),
  ('astronomy-and-astrophysics', 'physics-and-astronomy', 'subfields/3103', 1),
  ('atomic-and-molecular-physics-and-optics', 'physics-and-astronomy', 'subfields/3107', 2),
  ('condensed-matter-physics', 'physics-and-astronomy', 'subfields/3104', 3),
  ('instrumentation', 'physics-and-astronomy', 'subfields/3105', 4),
  ('nuclear-and-high-energy-physics', 'physics-and-astronomy', 'subfields/3106', 5),
  ('radiation', 'physics-and-astronomy', 'subfields/3108', 6),
  ('statistical-and-nonlinear-physics', 'physics-and-astronomy', 'subfields/3109', 7),
  ('applied-psychology', 'psychology', 'subfields/3202', 0),
  ('clinical-psychology', 'psychology', 'subfields/3203', 1),
  ('developmental-and-educational-psychology', 'psychology', 'subfields/3204', 2),
  ('experimental-and-cognitive-psychology', 'psychology', 'subfields/3205', 3),
  ('general-psychology', 'psychology', 'subfields/3200', 4),
  ('neuropsychology-and-physiological-psychology', 'psychology', 'subfields/3206', 5),
  ('social-psychology', 'psychology', 'subfields/3207', 6),
  ('anthropology', 'social-sciences', 'subfields/3314', 0),
  ('archeology', 'social-sciences', 'subfields/3302', 1),
  ('communication', 'social-sciences', 'subfields/3315', 2),
  ('cultural-studies', 'social-sciences', 'subfields/3316', 3),
  ('demography', 'social-sciences', 'subfields/3317', 4),
  ('development', 'social-sciences', 'subfields/3303', 5),
  ('education', 'social-sciences', 'subfields/3304', 6),
  ('gender-studies', 'social-sciences', 'subfields/3318', 7),
  ('general-social-sciences', 'social-sciences', 'subfields/3300', 8),
  ('geography-planning-and-development', 'social-sciences', 'subfields/3305', 9),
  ('health', 'social-sciences', 'subfields/3306', 10),
  ('human-factors-and-ergonomics', 'social-sciences', 'subfields/3307', 11),
  ('law', 'social-sciences', 'subfields/3308', 12),
  ('library-and-information-sciences', 'social-sciences', 'subfields/3309', 13),
  ('life-span-and-life-course-studies', 'social-sciences', 'subfields/3319', 14),
  ('linguistics-and-language', 'social-sciences', 'subfields/3310', 15),
  ('political-science-and-international-relations', 'social-sciences', 'subfields/3320', 16),
  ('public-administration', 'social-sciences', 'subfields/3321', 17),
  ('safety-research', 'social-sciences', 'subfields/3311', 18),
  ('sociology-and-political-science', 'social-sciences', 'subfields/3312', 19),
  ('transportation', 'social-sciences', 'subfields/3313', 20),
  ('urban-studies', 'social-sciences', 'subfields/3322', 21),
  ('equine', 'veterinary', 'subfields/3402', 0),
  ('small-animals', 'veterinary', 'subfields/3404', 1)
) as v(slug, parent_slug, external_id, sort_order)
join public.taxonomy_nodes as parent
  on parent.slug = v.parent_slug
 and parent.level = 'field';

alter table public.taxonomy_nodes enable row level security;
alter table public.taxonomy_nodes force row level security;

create policy taxonomy_nodes_select
  on public.taxonomy_nodes
  for select
  to anon, authenticated
  using (true);

create policy taxonomy_nodes_admin_write
  on public.taxonomy_nodes
  for all
  to authenticated
  using (
    exists (
      select 1
        from public.users
       where users.id = (select auth.uid())
         and users.role = 'admin'
    )
  )
  with check (
    exists (
      select 1
        from public.users
       where users.id = (select auth.uid())
         and users.role = 'admin'
    )
  );

revoke all on table public.taxonomy_nodes from public, anon, authenticated;
grant select (id, slug, parent_id, level, scheme, external_id, sort_order)
  on public.taxonomy_nodes to anon, authenticated;
grant insert (slug, parent_id, level, scheme, external_id, sort_order)
  on public.taxonomy_nodes to authenticated;
grant update (slug, parent_id, level, scheme, external_id, sort_order)
  on public.taxonomy_nodes to authenticated;
grant delete on public.taxonomy_nodes to authenticated;

revoke all on function public.guard_taxonomy_node() from public, anon, authenticated;
revoke all on function public.legacy_discipline_field_slug(text) from public, anon, authenticated;
