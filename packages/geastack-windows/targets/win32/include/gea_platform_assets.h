#pragma once
extern "C" bool gea_embedded_asset_lookup(const char *, const unsigned char **, unsigned long *);
static bool embeddedAssetLookup(const char *path, const unsigned char **data, unsigned long *length)
{
	return gea_embedded_asset_lookup(path, data, length);
}
