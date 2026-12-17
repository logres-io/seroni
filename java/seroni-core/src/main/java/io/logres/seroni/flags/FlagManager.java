package io.logres.seroni.flags;

import io.logres.seroni.context.Context;
import io.logres.seroni.flags.FlagModel.ClientOverrideInput;
import io.logres.seroni.flags.FlagModel.ManagedFlag;
import io.logres.seroni.flags.FlagModel.UpdateFlagInput;
import java.util.List;

/** Optional read/write management contract implemented by memory, database, redis, and platform drivers. */
public interface FlagManager {

  void syncDefinitions(List<FlagDefinition> definitions);

  List<ManagedFlag> listFlags();

  ManagedFlag getFlag(String key);

  ManagedFlag updateFlag(Context context, String key, UpdateFlagInput input);

  ManagedFlag setClientOverride(Context context, String key, String clientId, ClientOverrideInput input);

  ManagedFlag deleteClientOverride(Context context, String key, String clientId);

  void deleteOrphan(Context context, String key);
}
