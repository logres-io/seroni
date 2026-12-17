package io.logres.seroni.clientlifecycle;

import org.jspecify.annotations.Nullable;

/**
 * One file of an export, as its manifest lists it.
 *
 * @param hook the hook that wrote it
 * @param name its name
 * @param key its key in the export store
 * @param contentType its content type, or null for the store's default
 * @param bytes its size
 * @param sha256 the hex SHA-256 of its bytes
 */
public record ExportFile(String hook, String name, String key, @Nullable String contentType, long bytes, String sha256) {}
