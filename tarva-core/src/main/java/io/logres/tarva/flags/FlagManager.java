package io.logres.tarva.flags;

import io.logres.tarva.context.Context;
import io.logres.tarva.flags.FlagModel.ClientOverrideInput;
import io.logres.tarva.flags.FlagModel.ManagedFlag;
import io.logres.tarva.flags.FlagModel.UpdateFlagInput;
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
