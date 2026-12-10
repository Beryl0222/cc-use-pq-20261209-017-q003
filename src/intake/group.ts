/**
 * Grouped-packet (成组包) support.
 *
 * The new terminal writes several scans as members of one BD01 frame whose
 * payload is `{ kind: "group", members: [...] }` (a bare JSON array of
 * movements is accepted as well). This module re-exports the parsing,
 * comparison and encoding helpers used by the archive reader and the
 * cross-representation reconciliation.
 */
export {
  groupRecord,
  groupPacket,
  groupList,
  isGroupRecord,
  expandGroupMembers,
  normalizeEncodeValue,
  prepareEncodeValues,
  memberSignature,
  contentFingerprint,
  sameMemberContent,
  diffMemberLists,
  encodeArchive,
  encodeGroupArchive,
  encodeGroupedArchive,
  encodeGroupTape,
  encodeGroupBundle,
  encodeGroup,
  encodeGroups,
  encodeGroupPacket,
  readGroupArchive,
  ArchiveReader,
} from "./archive.js";
export type {
  EncodingForm,
  EvidenceAlternative,
  GroupDescriptor,
  MemberSignature,
  MemberDifference,
  Entry,
  Archive,
  Header,
  Origin,
  Move,
  MoveKind,
} from "./archive.js";
