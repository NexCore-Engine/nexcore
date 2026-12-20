/*M!999999\- enable the sandbox mode */ 
-- MariaDB dump 10.19  Distrib 10.11.14-MariaDB, for debian-linux-gnu (x86_64)
--
-- ------------------------------------------------------

--
-- Table structure for table `boutique_catalog`
--

CREATE TABLE IF NOT EXISTS `boutique_catalog` (
  `item_id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `slot_group` varchar(32) NOT NULL,
  `master_category` varchar(64) NOT NULL,
  `sub_category` varchar(64) NOT NULL,
  `article_type` varchar(64) NOT NULL,
  `base_colour` varchar(32) DEFAULT NULL,
  `season` varchar(32) DEFAULT NULL,
  `usage_type` varchar(32) DEFAULT NULL,
  `product_display_name` varchar(255) NOT NULL,
  `dedup_hash` char(64) GENERATED ALWAYS AS (sha2(concat_ws('|',lcase(trim(coalesce(`slot_group`,''))),lcase(trim(coalesce(`article_type`,''))),lcase(trim(coalesce(`base_colour`,''))),lcase(trim(coalesce(`product_display_name`,'')))),256)) STORED,
  PRIMARY KEY (`item_id`),
  UNIQUE KEY `uq_boutique_dedup_hash` (`dedup_hash`),
  KEY `idx_slot_article` (`slot_group`,`article_type`),
  KEY `idx_colour` (`base_colour`),
  FULLTEXT KEY `ft_product_name` (`product_display_name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `character_agendas`
--

CREATE TABLE IF NOT EXISTS `character_agendas` (
  `agenda_id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `entity_id` int(10) unsigned NOT NULL,
  `realm_id` int(10) unsigned NOT NULL,
  `goal_title` varchar(160) NOT NULL,
  `phase` varchar(32) NOT NULL DEFAULT 'observing',
  `target_location_id` int(10) unsigned DEFAULT NULL,
  `somatic_escalation_bpm` int(11) NOT NULL DEFAULT 115,
  `stealth_mode` tinyint(1) NOT NULL DEFAULT 0,
  `progress_notes` varchar(255) DEFAULT NULL,
  `updated_at` timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`agenda_id`),
  KEY `idx_agenda_realm_phase` (`realm_id`,`phase`),
  KEY `idx_agenda_entity` (`entity_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
--
-- Table structure for table `character_attire_state`
--

CREATE TABLE IF NOT EXISTS `character_attire_state` (
  `entity_id` int(10) unsigned NOT NULL,
  `outfit_id` int(10) unsigned DEFAULT NULL,
  `slots_json` longtext NOT NULL,
  `updated_at` timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`entity_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `character_custom_emotions`
--

CREATE TABLE IF NOT EXISTS `character_custom_emotions` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `entity_id` int(10) unsigned NOT NULL,
  `emotion_key` varchar(48) NOT NULL,
  `label` varchar(80) NOT NULL,
  `instruction` text NOT NULL,
  `created_at` timestamp NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_custom_emotion_entity_key` (`entity_id`,`emotion_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `character_somatic_history`
--

CREATE TABLE IF NOT EXISTS `character_somatic_history` (
  `somatic_id` bigint(20) NOT NULL AUTO_INCREMENT,
  `entity_id` int(11) NOT NULL,
  `realm_id` int(11) DEFAULT NULL,
  `chat_id` varchar(255) DEFAULT NULL,
  `message_index` int(11) DEFAULT NULL,
  `nervous_system_mode` varchar(64) NOT NULL,
  `arousal_score` tinyint(3) unsigned NOT NULL DEFAULT 25,
  `estimated_bpm` smallint(5) unsigned NOT NULL DEFAULT 70,
  `somatic_tell` text DEFAULT NULL,
  `contact_reaction` text DEFAULT NULL,
  `lingering_inertia` text DEFAULT NULL,
  `recorded_at` timestamp NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`somatic_id`),
  KEY `idx_somatic_entity_time` (`entity_id`,`recorded_at`),
  KEY `idx_somatic_chat` (`chat_id`,`message_index`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `character_sprite_sets`
--

CREATE TABLE IF NOT EXISTS `character_sprite_sets` (
  `set_id` int(11) NOT NULL AUTO_INCREMENT,
  `entity_id` int(10) unsigned NOT NULL,
  `set_slug` varchar(96) NOT NULL,
  `set_name` varchar(120) NOT NULL,
  `framing_preset` varchar(64) NOT NULL DEFAULT 'waist_up',
  `style_preset` varchar(255) DEFAULT NULL,
  `wardrobe_id` int(10) unsigned DEFAULT NULL,
  `attire_text` text DEFAULT NULL,
  `is_active` tinyint(1) NOT NULL DEFAULT 0,
  `sprite_count` int(11) NOT NULL DEFAULT 0,
  `updated_at` timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`set_id`),
  UNIQUE KEY `uq_sprite_set_entity_slug` (`entity_id`,`set_slug`),
  KEY `idx_sprite_set_active` (`entity_id`,`is_active`),
  KEY `idx_sprite_set_wardrobe` (`entity_id`,`wardrobe_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `chat_archive`
--

CREATE TABLE IF NOT EXISTS `chat_archive` (
  `archive_id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `realm_id` int(10) unsigned DEFAULT NULL,
  `source_instance` varchar(64) DEFAULT NULL,
  `source_chat_file` varchar(255) DEFAULT NULL,
  `chat_type` enum('individual','group') NOT NULL,
  `chat_id` varchar(255) NOT NULL,
  `group_or_char_name` varchar(255) NOT NULL,
  `message_index` int(10) unsigned NOT NULL,
  `sender_name` varchar(255) NOT NULL,
  `is_user` tinyint(1) NOT NULL DEFAULT 0,
  `send_date` varchar(128) DEFAULT NULL,
  `content` mediumtext NOT NULL,
  `message_hash` char(64) NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`archive_id`),
  UNIQUE KEY `uk_archive_msg_hash` (`message_hash`),
  KEY `idx_archive_type_name_idx` (`chat_type`,`group_or_char_name`,`message_index`),
  KEY `idx_archive_chat_id_idx` (`chat_id`,`message_index`),
  KEY `idx_archive_sender` (`sender_name`),
  KEY `idx_ca_realm` (`realm_id`),
  KEY `idx_ca_realm_msg` (`realm_id`,`message_index`),
  KEY `idx_ca_realm_mes` (`realm_id`,`message_index`),
  KEY `idx_ca_chat_mes` (`chat_id`,`message_index`),
  FULLTEXT KEY `ft_archive_content` (`content`),
  CONSTRAINT `fk_ca_realm` FOREIGN KEY (`realm_id`) REFERENCES `realms` (`realm_id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `chat_groups`
--

CREATE TABLE IF NOT EXISTS `chat_groups` (
  `group_id` varchar(128) NOT NULL,
  `st_user` varchar(128) NOT NULL DEFAULT 'default-user',
  `realm_id` varchar(64) DEFAULT NULL,
  `name` varchar(255) NOT NULL,
  `avatar_url` varchar(512) DEFAULT NULL,
  `members_json` longtext NOT NULL,
  `allow_self_responses` tinyint(1) DEFAULT 0,
  `activation_strategy` int(11) DEFAULT 0,
  `active_chat_id` varchar(255) DEFAULT NULL,
  `raw_group_json` longtext DEFAULT NULL,
  `is_deleted` tinyint(1) DEFAULT 0,
  `updated_at` datetime DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`group_id`),
  KEY `idx_cg_realm` (`realm_id`),
  KEY `idx_cg_st_user` (`st_user`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `chat_messages`
--

CREATE TABLE IF NOT EXISTS `chat_messages` (
  `id` bigint(20) NOT NULL AUTO_INCREMENT,
  `session_id` varchar(128) NOT NULL,
  `mes_index` int(11) NOT NULL,
  `name` varchar(255) DEFAULT NULL,
  `is_user` tinyint(1) DEFAULT 0,
  `is_system` tinyint(1) DEFAULT 0,
  `send_date` varchar(128) DEFAULT NULL,
  `mes` longtext NOT NULL,
  `swipes_json` longtext DEFAULT NULL,
  `swipe_id` int(11) DEFAULT 0,
  `extra_json` longtext DEFAULT NULL,
  `msg_hash` char(40) NOT NULL,
  `witnessed_by_json` text DEFAULT NULL,
  `known_by_json` text DEFAULT NULL,
  `visibility_scope` enum('public','witnessed','secret') NOT NULL DEFAULT 'public',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_session_mes` (`session_id`,`mes_index`),
  KEY `idx_cm_session_idx` (`session_id`,`mes_index`),
  FULLTEXT KEY `ft_mes` (`mes`),
  CONSTRAINT `fk_msg_session` FOREIGN KEY (`session_id`) REFERENCES `chat_sessions` (`session_id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `chat_sessions`
--

CREATE TABLE IF NOT EXISTS `chat_sessions` (
  `session_id` varchar(128) NOT NULL,
  `st_user` varchar(128) NOT NULL DEFAULT 'default-user',
  `source_instance` varchar(64) DEFAULT NULL,
  `realm_id` varchar(64) DEFAULT NULL,
  `owner_type` enum('character','group') NOT NULL,
  `owner_key` varchar(255) NOT NULL,
  `chat_name` varchar(255) NOT NULL,
  `chat_metadata_json` longtext DEFAULT NULL,
  `message_count` int(11) DEFAULT 0,
  `last_message_preview` varchar(512) DEFAULT NULL,
  `last_mes_at` datetime DEFAULT NULL,
  `is_deleted` tinyint(1) DEFAULT 0,
  `created_at` datetime DEFAULT current_timestamp(),
  `updated_at` datetime DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`session_id`),
  UNIQUE KEY `uq_user_owner_chat` (`st_user`,`owner_type`,`owner_key`,`chat_name`),
  KEY `idx_cs_realm` (`realm_id`),
  KEY `idx_cs_owner` (`owner_type`,`owner_key`),
  KEY `idx_cs_last_mes` (`last_mes_at`),
  KEY `idx_cs_st_user` (`st_user`),
  KEY `idx_cs_realm_owner` (`realm_id`,`owner_type`,`owner_key`),
  KEY `idx_cs_realm_del_owner` (`realm_id`,`is_deleted`,`owner_key`),
  KEY `idx_cs_realm_deleted` (`realm_id`,`is_deleted`,`last_mes_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `chat_transfer_audit`
--

CREATE TABLE IF NOT EXISTS `chat_transfer_audit` (
  `id` bigint(20) NOT NULL AUTO_INCREMENT,
  `transferred_at` datetime DEFAULT current_timestamp(),
  `group_id` varchar(128) NOT NULL,
  `group_name` varchar(255) NOT NULL,
  `from_user` varchar(128) NOT NULL,
  `to_user` varchar(128) NOT NULL,
  `sessions_moved` int(11) NOT NULL DEFAULT 0,
  `messages_moved` int(11) NOT NULL DEFAULT 0,
  PRIMARY KEY (`id`),
  KEY `idx_cta_time` (`transferred_at`),
  KEY `idx_cta_group` (`group_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `entities`
--

CREATE TABLE IF NOT EXISTS `entities` (
  `entity_id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `slug` varchar(191) NOT NULL,
  `character_key` varchar(191) DEFAULT NULL,
  `display_name` varchar(255) NOT NULL,
  `entity_type` enum('character','location','object','event') NOT NULL,
  `home_realm_id` int(10) unsigned DEFAULT NULL,
  `summary` text DEFAULT NULL,
  `card_description` text DEFAULT NULL,
  `card_personality` text DEFAULT NULL,
  `card_scenario` text DEFAULT NULL,
  `card_first_mes` text DEFAULT NULL,
  `card_tags` text DEFAULT NULL,
  `avatar_file` varchar(255) DEFAULT NULL,
  `entity_category` varchar(32) DEFAULT 'human',
  `metadata_json` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL CHECK (json_valid(`metadata_json`)),
  `created_at` timestamp NOT NULL DEFAULT current_timestamp(),
  `updated_at` timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  `locked_fields_json` text DEFAULT NULL,
  PRIMARY KEY (`entity_id`),
  UNIQUE KEY `uk_entities_character_key` (`character_key`),
  KEY `idx_entities_type_name` (`entity_type`,`display_name`),
  KEY `idx_ent_home_realm` (`home_realm_id`),
  KEY `idx_entities_slug` (`slug`),
  KEY `idx_entities_realm_name` (`home_realm_id`,`display_name`),
  CONSTRAINT `fk_ent_home_realm` FOREIGN KEY (`home_realm_id`) REFERENCES `realms` (`realm_id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `entities_backup_20261208_230452`
--

CREATE TABLE IF NOT EXISTS `entities_backup_20261208_230452` (
  `entity_id` bigint(20) unsigned NOT NULL DEFAULT 0,
  `slug` varchar(191) NOT NULL,
  `display_name` varchar(255) NOT NULL,
  `entity_type` enum('character','location','object','event') NOT NULL,
  `home_realm_id` int(10) unsigned DEFAULT NULL,
  `summary` text DEFAULT NULL,
  `metadata_json` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL CHECK (json_valid(`metadata_json`)),
  `created_at` timestamp NOT NULL DEFAULT current_timestamp(),
  `updated_at` timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp()
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `entities_backup_20261208_230543`
--

CREATE TABLE IF NOT EXISTS `entities_backup_20261208_230543` (
  `entity_id` bigint(20) unsigned NOT NULL DEFAULT 0,
  `slug` varchar(191) NOT NULL,
  `display_name` varchar(255) NOT NULL,
  `entity_type` enum('character','location','object','event') NOT NULL,
  `home_realm_id` int(10) unsigned DEFAULT NULL,
  `summary` text DEFAULT NULL,
  `metadata_json` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL CHECK (json_valid(`metadata_json`)),
  `created_at` timestamp NOT NULL DEFAULT current_timestamp(),
  `updated_at` timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp()
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `entities_backup_20261208_master`
--

CREATE TABLE IF NOT EXISTS `entities_backup_20261208_master` (
  `entity_id` bigint(20) unsigned NOT NULL DEFAULT 0,
  `slug` varchar(191) NOT NULL,
  `display_name` varchar(255) NOT NULL,
  `entity_type` enum('character','location','object','event') NOT NULL,
  `home_realm_id` int(10) unsigned DEFAULT NULL,
  `summary` text DEFAULT NULL,
  `metadata_json` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL CHECK (json_valid(`metadata_json`)),
  `created_at` timestamp NOT NULL DEFAULT current_timestamp(),
  `updated_at` timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp()
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `entity_realms`
--

CREATE TABLE IF NOT EXISTS `entity_realms` (
  `entity_id` bigint(20) unsigned NOT NULL,
  `realm_id` int(10) unsigned NOT NULL,
  `is_primary_realm` tinyint(1) NOT NULL DEFAULT 0,
  `realm_role` varchar(128) DEFAULT NULL,
  PRIMARY KEY (`entity_id`,`realm_id`),
  KEY `fk_er_realm` (`realm_id`),
  CONSTRAINT `fk_er_entity` FOREIGN KEY (`entity_id`) REFERENCES `entities` (`entity_id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `fk_er_realm` FOREIGN KEY (`realm_id`) REFERENCES `realms` (`realm_id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `entity_realms_backup_20261208_master`
--

CREATE TABLE IF NOT EXISTS `entity_realms_backup_20261208_master` (
  `entity_id` bigint(20) unsigned NOT NULL,
  `realm_id` int(10) unsigned NOT NULL,
  `is_primary_realm` tinyint(1) NOT NULL DEFAULT 0,
  `realm_role` varchar(128) DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `entity_relationships`
--

CREATE TABLE IF NOT EXISTS `entity_relationships` (
  `rel_id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `subject_entity_id` bigint(20) unsigned NOT NULL,
  `predicate` varchar(128) NOT NULL,
  `object_entity_id` bigint(20) unsigned NOT NULL,
  `notes` text DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT current_timestamp(),
  `updated_at` timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`rel_id`),
  UNIQUE KEY `uk_rel_triple` (`subject_entity_id`,`predicate`,`object_entity_id`),
  KEY `idx_rel_subject` (`subject_entity_id`,`predicate`),
  KEY `idx_rel_object` (`object_entity_id`,`predicate`),
  KEY `idx_er_subj_pred` (`subject_entity_id`,`predicate`),
  CONSTRAINT `fk_rel_object` FOREIGN KEY (`object_entity_id`) REFERENCES `entities` (`entity_id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `fk_rel_subject` FOREIGN KEY (`subject_entity_id`) REFERENCES `entities` (`entity_id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `fragment_entity_map`
--

CREATE TABLE IF NOT EXISTS `fragment_entity_map` (
  `fragment_id` bigint(20) unsigned NOT NULL,
  `entity_id` bigint(20) unsigned NOT NULL,
  `relation_role` varchar(64) NOT NULL DEFAULT 'mentioned',
  PRIMARY KEY (`fragment_id`,`entity_id`,`relation_role`),
  KEY `idx_fem_entity` (`entity_id`),
  KEY `idx_fem_frag_ent` (`fragment_id`,`entity_id`),
  KEY `idx_fem_entity_frag` (`entity_id`,`fragment_id`,`relation_role`),
  CONSTRAINT `fk_fem_entity` FOREIGN KEY (`entity_id`) REFERENCES `entities` (`entity_id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `fk_fem_fragment` FOREIGN KEY (`fragment_id`) REFERENCES `lore_fragments` (`fragment_id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `fragment_entity_map_backup_20261208_230452`
--

CREATE TABLE IF NOT EXISTS `fragment_entity_map_backup_20261208_230452` (
  `fragment_id` bigint(20) unsigned NOT NULL,
  `entity_id` bigint(20) unsigned NOT NULL,
  `relation_role` varchar(64) NOT NULL DEFAULT 'mentioned'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `fragment_entity_map_backup_20261208_230543`
--

CREATE TABLE IF NOT EXISTS `fragment_entity_map_backup_20261208_230543` (
  `fragment_id` bigint(20) unsigned NOT NULL,
  `entity_id` bigint(20) unsigned NOT NULL,
  `relation_role` varchar(64) NOT NULL DEFAULT 'mentioned'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `fragment_entity_map_backup_20261208_master`
--

CREATE TABLE IF NOT EXISTS `fragment_entity_map_backup_20261208_master` (
  `fragment_id` bigint(20) unsigned NOT NULL,
  `entity_id` bigint(20) unsigned NOT NULL,
  `relation_role` varchar(64) NOT NULL DEFAULT 'mentioned'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `location_edges`
--

CREATE TABLE IF NOT EXISTS `location_edges` (
  `edge_id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `realm_id` int(10) unsigned NOT NULL,
  `from_location_id` int(10) unsigned NOT NULL,
  `to_location_id` int(10) unsigned NOT NULL,
  `connection_type` varchar(48) NOT NULL DEFAULT 'door',
  `is_locked` tinyint(1) NOT NULL DEFAULT 0,
  `line_of_sight` tinyint(1) NOT NULL DEFAULT 0,
  `acoustic_bleed` tinyint(1) NOT NULL DEFAULT 0,
  `bidirectional` tinyint(1) NOT NULL DEFAULT 1,
  `notes` varchar(255) DEFAULT NULL,
  `created_at` timestamp NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`edge_id`),
  KEY `idx_edge_realm_from` (`realm_id`,`from_location_id`),
  KEY `idx_edge_realm_to` (`realm_id`,`to_location_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
--
-- Table structure for table `lodge_authors_notes`
--

CREATE TABLE IF NOT EXISTS `lodge_authors_notes` (
  `note_id` int(11) NOT NULL AUTO_INCREMENT,
  `title` varchar(120) NOT NULL,
  `content` text NOT NULL,
  `realm_id` int(11) NOT NULL DEFAULT 6,
  `injection_depth` int(11) NOT NULL DEFAULT 1,
  `sort_order` int(11) NOT NULL DEFAULT 10,
  `is_enabled` tinyint(1) NOT NULL DEFAULT 1,
  `updated_at` timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`note_id`),
  KEY `idx_lan_realm_enabled` (`realm_id`,`is_enabled`,`sort_order`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `lore_fragments`
--

CREATE TABLE IF NOT EXISTS `lore_fragments` (
  `fragment_id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `realm_id` int(10) unsigned DEFAULT NULL,
  `character_key` varchar(191) DEFAULT NULL,
  `fragment_type` varchar(64) NOT NULL DEFAULT 'world_lore',
  `story_arc` varchar(64) DEFAULT NULL,
  `source_lorebook` varchar(255) DEFAULT NULL,
  `is_archived_arc` tinyint(1) NOT NULL DEFAULT 0,
  `is_active` tinyint(1) NOT NULL DEFAULT 1,
  `title` varchar(255) DEFAULT NULL,
  `content` mediumtext NOT NULL,
  `content_hash` char(64) NOT NULL,
  `trigger_keys` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL CHECK (json_valid(`trigger_keys`)),
  `is_keyword_only` tinyint(1) NOT NULL DEFAULT 0,
  `priority` int(11) NOT NULL DEFAULT 100,
  `is_constant` tinyint(1) NOT NULL DEFAULT 0,
  `is_enabled` tinyint(1) NOT NULL DEFAULT 1,
  `visibility` enum('public','public_lodge','staff_only','participants_only') NOT NULL DEFAULT 'participants_only',
  `origin_location_id` bigint(20) unsigned DEFAULT NULL,
  `source_chat` varchar(255) DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT current_timestamp(),
  `updated_at` timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  `witnessed_by_json` text DEFAULT NULL,
  `known_by_json` text DEFAULT NULL,
  `visibility_scope` enum('public','witnessed','secret') NOT NULL DEFAULT 'public',
  `parent_id` bigint(20) unsigned DEFAULT NULL,
  `pos_x` double NOT NULL DEFAULT 0,
  `pos_y` double NOT NULL DEFAULT 0,
  `pos_z` double NOT NULL DEFAULT 0,
  `map_scale` enum('realm','region','building','wing','room') NOT NULL DEFAULT 'region',
  `unit_meters` double NOT NULL DEFAULT 1,
  `show_on_map` tinyint(1) NOT NULL DEFAULT 1,
  `map_bg_url` varchar(512) DEFAULT NULL,
  PRIMARY KEY (`fragment_id`),
  KEY `idx_lore_parent_id` (`parent_id`),
  KEY `idx_fragments_hash` (`content_hash`),
  KEY `idx_fragments_enabled_constant_priority` (`is_enabled`,`is_constant`,`priority`),
  KEY `idx_fragments_source_chat` (`source_chat`),
  KEY `idx_fragments_visibility` (`visibility`),
  KEY `idx_fragments_origin_loc` (`origin_location_id`),
  KEY `idx_lf_realm` (`realm_id`),
  KEY `idx_lf_type_arc` (`fragment_type`,`story_arc`,`is_archived_arc`),
  KEY `idx_lf_realm_active` (`realm_id`,`is_active`),
  KEY `idx_lf_realm_charkey` (`realm_id`,`character_key`),
  KEY `idx_lf_query_gate` (`is_enabled`,`realm_id`,`is_archived_arc`,`is_constant`,`priority`),
  FULLTEXT KEY `ft_fragments_content` (`title`,`content`),
  CONSTRAINT `fk_fragments_origin_loc` FOREIGN KEY (`origin_location_id`) REFERENCES `entities` (`entity_id`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `fk_lf_realm` FOREIGN KEY (`realm_id`) REFERENCES `realms` (`realm_id`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `fk_lore_parent` FOREIGN KEY (`parent_id`) REFERENCES `lore_fragments` (`fragment_id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `lore_fragments_backup_20261204`
--

CREATE TABLE IF NOT EXISTS `lore_fragments_backup_20261204` (
  `fragment_id` bigint(20) unsigned NOT NULL DEFAULT 0,
  `title` varchar(255) DEFAULT NULL,
  `content` mediumtext NOT NULL,
  `content_hash` char(64) NOT NULL,
  `trigger_keys` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL CHECK (json_valid(`trigger_keys`)),
  `priority` int(11) NOT NULL DEFAULT 100,
  `is_constant` tinyint(1) NOT NULL DEFAULT 0,
  `is_enabled` tinyint(1) NOT NULL DEFAULT 1,
  `visibility` enum('public','public_lodge','staff_only','participants_only') NOT NULL DEFAULT 'participants_only',
  `origin_location_id` bigint(20) unsigned DEFAULT NULL,
  `source_chat` varchar(255) DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT current_timestamp(),
  `updated_at` timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp()
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `lore_settings`
--

CREATE TABLE IF NOT EXISTS `lore_settings` (
  `setting_key` varchar(100) NOT NULL,
  `setting_value` text NOT NULL,
  `updated_at` timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`setting_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
--
-- Table structure for table `realm_environment`
--

CREATE TABLE IF NOT EXISTS `realm_environment` (
  `realm_id` int(10) unsigned NOT NULL,
  `in_world_datetime` datetime NOT NULL,
  `time_of_day` varchar(32) NOT NULL DEFAULT 'evening',
  `weather_summary` varchar(120) NOT NULL DEFAULT 'Clear & Crisp',
  `temperature_c` int(11) NOT NULL DEFAULT 14,
  `ambient_lighting` varchar(120) NOT NULL DEFAULT 'Warm indoor lamps',
  `minutes_per_turn` int(11) NOT NULL DEFAULT 5,
  `updated_at` timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`realm_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
--
-- Table structure for table `realms`
--

CREATE TABLE IF NOT EXISTS `realms` (
  `realm_id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `realm_slug` varchar(64) NOT NULL,
  `realm_name` varchar(128) NOT NULL,
  `description` text DEFAULT NULL,
  `is_active` tinyint(1) NOT NULL DEFAULT 1,
  PRIMARY KEY (`realm_id`),
  UNIQUE KEY `uk_realm_slug` (`realm_slug`),
  KEY `idx_realm_slug` (`realm_slug`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `sprite_framing_presets`
--

CREATE TABLE IF NOT EXISTS `sprite_framing_presets` (
  `preset_key` varchar(64) NOT NULL,
  `label` varchar(120) NOT NULL,
  `prompt` text NOT NULL,
  `boundary_lock` text NOT NULL,
  `allow_props` text NOT NULL,
  `is_builtin` tinyint(1) NOT NULL DEFAULT 0,
  `sort_order` int(11) NOT NULL DEFAULT 100,
  `updated_at` timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`preset_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `wardrobe_outfits`
--

CREATE TABLE IF NOT EXISTS `wardrobe_outfits` (
  `outfit_id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `entity_id` bigint(20) unsigned DEFAULT NULL,
  `character_key` varchar(191) DEFAULT NULL,
  `realm_id` int(10) unsigned DEFAULT NULL,
  `outfit_name` varchar(160) NOT NULL,
  `category` varchar(64) NOT NULL DEFAULT 'general',
  `outfit_description` text NOT NULL,
  `trigger_keys` varchar(512) DEFAULT NULL,
  `slots_json` longtext DEFAULT NULL,
  `is_active` tinyint(1) NOT NULL DEFAULT 1,
  `is_default` tinyint(1) NOT NULL DEFAULT 0,
  `created_at` timestamp NOT NULL DEFAULT current_timestamp(),
  `updated_at` timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`outfit_id`),
  UNIQUE KEY `uq_entity_outfit` (`entity_id`,`outfit_name`),
  KEY `idx_wardrobe_category` (`category`),
  KEY `idx_wo_entity_active` (`entity_id`,`is_active`),
  CONSTRAINT `fk_wardrobe_entity` FOREIGN KEY (`entity_id`) REFERENCES `entities` (`entity_id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--
-- Table structure for table `world_objects`
--

CREATE TABLE IF NOT EXISTS `world_objects` (
  `object_id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `realm_id` int(10) unsigned NOT NULL,
  `location_id` int(10) unsigned NOT NULL,
  `name` varchar(128) NOT NULL,
  `object_type` varchar(48) NOT NULL DEFAULT 'prop',
  `state_json` text DEFAULT NULL,
  `description` varchar(255) DEFAULT NULL,
  `updated_at` timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`object_id`),
  KEY `idx_obj_realm_loc` (`realm_id`,`location_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
--
-- Table structure for table `world_triggers`
--

CREATE TABLE IF NOT EXISTS `world_triggers` (
  `trigger_id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `realm_id` int(10) unsigned NOT NULL,
  `location_id` int(10) unsigned DEFAULT NULL,
  `trigger_name` varchar(128) NOT NULL,
  `condition_type` varchar(48) NOT NULL DEFAULT 'on_enter_location',
  `condition_value` varchar(255) DEFAULT NULL,
  `action_type` varchar(48) NOT NULL DEFAULT 'inject_director_note',
  `action_payload` text DEFAULT NULL,
  `one_shot` tinyint(1) NOT NULL DEFAULT 1,
  `has_fired` tinyint(1) NOT NULL DEFAULT 0,
  `is_active` tinyint(1) NOT NULL DEFAULT 1,
  `created_at` timestamp NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`trigger_id`),
  KEY `idx_trig_realm_active` (`realm_id`,`is_active`,`has_fired`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
--
-- Dumping routines for database 'sillytavern_dev'
--
-- Dump completed on 2026-12-14  3:19:54

CREATE TABLE IF NOT EXISTS `spatial_backdrops` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `realm_id` int(11) NOT NULL,
  `parent_id` int(11) NOT NULL DEFAULT 0,
  `pos_z` int(11) NOT NULL DEFAULT 0,
  `map_bg_url` varchar(512) NOT NULL,
  `opacity` decimal(3,2) NOT NULL DEFAULT 0.45,
  `updated_at` timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_realm_parent_z` (`realm_id`,`parent_id`,`pos_z`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


CREATE TABLE IF NOT EXISTS scene_loadouts (
    loadout_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    realm_id INT UNSIGNED NOT NULL,
    name VARCHAR(120) NOT NULL,
    location_entity_id BIGINT UNSIGNED NULL,
    location_name VARCHAR(191) NULL,
    environment_json LONGTEXT NULL,
    cast_attire_json LONGTEXT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    KEY idx_sl_realm (realm_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS turn_mutation_snapshots (
    snapshot_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    realm_id INT UNSIGNED NOT NULL,
    chat_id VARCHAR(191) NULL,
    summary VARCHAR(255) NOT NULL DEFAULT 'Turn state snapshot',
    snapshot_json LONGTEXT NOT NULL,
    reverted TINYINT(1) NOT NULL DEFAULT 0,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_tms_realm_rev (realm_id, reverted, snapshot_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- Phase 9: Per-Pair Relationship Gauges & Fog-of-War Knowledge Access
CREATE TABLE IF NOT EXISTS `character_relationship_gauges` (
  `gauge_id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `realm_id` int(10) unsigned NOT NULL DEFAULT 1,
  `entity_a_id` int(10) unsigned NOT NULL,
  `entity_b_id` int(10) unsigned NOT NULL,
  `trust` smallint(6) NOT NULL DEFAULT 0,
  `tension` tinyint(3) unsigned NOT NULL DEFAULT 0,
  `affinity` smallint(6) NOT NULL DEFAULT 0,
  `dynamic_label` varchar(160) DEFAULT NULL,
  `updated_at` timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`gauge_id`),
  UNIQUE KEY `uk_rel_gauge_pair` (`realm_id`,`entity_a_id`,`entity_b_id`),
  KEY `idx_rel_gauge_realm` (`realm_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
