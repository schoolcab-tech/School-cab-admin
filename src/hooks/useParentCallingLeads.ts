import {
  getParentCallingCalls,
  softDeleteParentCallingCall,
  updateParentCallingFollowUp,
  updateParentCallingLeadStatus,
  updateParentCallingLeadTag,
  updateParentCallingPaymentStatus,
  type ParentCallingCall,
  type ParentCallingPaymentStatus,
  type ParentCallingFollowUp,
  type ParentCallingLeadStatus,
  type ParentCallingOutcome,
} from "@/services/parentCallingLeadsService";
import { useSimpleQuery } from "./useSimpleQuery";
import { useSimpleMutation } from "./useSimpleMutation";

export const useParentCallingCalls = () => {
  return useSimpleQuery<ParentCallingCall[]>(
    () => getParentCallingCalls(),
    [],
    { requestTimeout: 60000 },
  );
};

export const useUpdateParentCallingFollowUp = () => {
  return useSimpleMutation<
    void,
    { id: string; followUpStatus: ParentCallingFollowUp }
  >({
    mutationFn: ({ id, followUpStatus }) =>
      updateParentCallingFollowUp(id, followUpStatus) as Promise<void>,
  });
};

export const useUpdateParentCallingLeadStatus = () => {
  return useSimpleMutation<
    void,
    { id: string; leadStatus: ParentCallingLeadStatus }
  >({
    mutationFn: ({ id, leadStatus }) =>
      updateParentCallingLeadStatus(id, leadStatus) as Promise<void>,
  });
};

export const useUpdateParentCallingLeadTag = () => {
  return useSimpleMutation<void, { id: string; leadTag: ParentCallingOutcome }>({
    mutationFn: ({ id, leadTag }) => updateParentCallingLeadTag(id, leadTag) as Promise<void>,
  });
};

export const useUpdateParentCallingPaymentStatus = () => {
  return useSimpleMutation<
    void,
    { id: string; paymentStatus: ParentCallingPaymentStatus | null }
  >({
    mutationFn: ({ id, paymentStatus }) =>
      updateParentCallingPaymentStatus(id, paymentStatus) as Promise<void>,
  });
};

export const useDeleteParentCallingCall = () => {
  return useSimpleMutation<void, string>({
    mutationFn: (id) => softDeleteParentCallingCall(id) as Promise<void>,
  });
};
